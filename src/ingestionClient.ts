import * as fs from 'node:fs';
import * as path from 'node:path';
import { debugLog } from './debug';
import { discoverMcpServers, DiscoveredMcpServer } from './mcpDiscovery';
import { RevaConfig } from './types';

// Registers known entities (User, Agent, and — best-effort — MCPServer)
// with Reva's directory ahead of time, so evaluation requests aren't the
// first time the RTG hears about them. Called from sessionStart.ts, which
// treats every function here as best-effort: a failure must never block a
// Claude Code session from starting, unlike rtgClient.ts's evaluate().
//
// User is checked (GET) and ingested every session — NOT gated behind
// checkPrincipalExists()/principal/exists (that RTG-side check is gone for
// good; this uses a separate, ingestion-side GET instead). If the GET finds
// no User yet, one is created via a single POST with attributes:
// [{name: "active", value: "false"}, {name: "registeredMachineIds", value:
// machineId}, {name: "agents", value: agentId}] — no separate PATCH needed
// on that path, since every value can just be included at creation time.
// `active` is never touched again once created; this plugin has no way to
// vet a human, so it never claims the record is a real, active user — a
// human/admin verification flow on the Reva side is expected to flip that
// flag once the person is confirmed. If the GET finds a User already there,
// registeredMachineIds and agents are instead PATCH-ADDed, each on its own
// (both Sets — must accumulate, not overwrite, since a different machine or
// a different account may have registered one already), every session, so
// logging in from a new machine or a new account gets appended rather than
// replacing what's already there.
//
// Request shapes this client relies on:
//   GET   {ingestionUrl}/policy-store/entity-types
//         -> [{id, name, schemaName}, ...]
//   POST  {ingestionUrl}/entity?entityTypeId={id}
//         body: { entityId, attributes: [{name,value}...], parents: [], children: [] }
//   PATCH {ingestionUrl}/entity/{entityId}?entityTypeId={id}
//         body: { attributeValue: {name, value}, op: "ADD", path: "ATTRIBUTE" }
//         used by addAttributeValue() below — exactly one attributeValue per
//         call, so updating N Set attributes on one entity this way is N
//         separate PATCH calls. Uses: User.registeredMachineIds
//         and User.agents, both genuine Sets that must accumulate rather
//         than be overwritten, but only ever one new value per session, so
//         batching wouldn't help here. Also reused for Agent.agentType even
//         though that one is scalar (see ingestAgent() below) — this ADD-op
//         PATCH is the only write-an-attribute shape this client uses, so an
//         existing Agent's agentType is updated through it too rather than
//         inventing an "overwrite" shape.
//   PATCH {ingestionUrl}/entity/bulk?entityTypeId={id}
//         body: [{ entityId, op: "ADD", path: "ATTRIBUTE", attributeValue: {name, value} }, ...]
//         DELIBERATELY UNUSED for Set attributes. It does NOT honour
//         op:"ADD" as an append — several ADD ops for registeredMcpServers
//         in one request return 200 and leave the attribute holding ONE
//         value, each op apparently overwriting the last. The single-entity
//         PATCH above appends correctly and is what
//         ingestDiscoveredMcpServers uses. Bulk semantics:
//         atomic at the HTTP level — a success response
//         confirms every item in the list, a request-level failure
//         (validation, ownership, downstream) confirms none of them, never a
//         per-item mixed result. The response body (a list of
//         {entityId,entityTypeId} echoed back per item) carries no
//         per-item status either way. Capped server-side at 100 items per
//         call (the service's default bulk size) — not enforced
//         here, since a single session realistically discovers a handful of
//         MCP servers at most.
//   GET   {ingestionUrl}/entity/{entityId}?entityTypeId={id}
//         -> 200 { id, entityType, source, ownerStoreId,
//                  entityAttributes: [{name,value}...], createdOn, updatedOn, name }
//         -> 404 or 400, both treated as not found (some backends return
//            400 rather than a clean 404 for an unresolvable entityId here)
//         used by fetchEntity() below. entityExists() only asks whether it
//         resolves 200 vs 404; ingestDiscoveredMcpServers also reads the
//         User's registeredMcpServers out of entityAttributes, to learn what
//         Reva already holds instead of remembering it locally.

interface EntityTypeRecord {
  id: string;
  name: string;
  schemaName: string;
}

interface EntityAttribute {
  name: string;
  value: string;
}

interface IngestionCacheEntry {
  userEntityTypeId?: string;
  agentEntityTypeId?: string;
  mcpServerEntityTypeId?: string;
  // Deliberately NOT here: which MCP servers have been ingested. That used to
  // be remembered locally, and a local belief about what a remote store holds
  // goes stale the moment the store changes underneath it (a new auth token,
  // a new store, a wipe, a migration). ingestDiscoveredMcpServers now reads
  // what Reva actually holds on every pass instead.
  //
  // Epoch ms of the last time an MCP discovery+ingestion pass was
  // TRIGGERED — not completed. Recorded synchronously by whichever caller
  // decides to spawn ingestMcpServers.ts (SessionStart, unconditionally
  // every session; a throttled UserPromptSubmit recheck — see
  // isMcpDiscoveryDue/recordMcpDiscoveryTriggered below), before the
  // detached child even starts. Recording at trigger time rather than
  // completion means a rapid burst of prompts can't each independently
  // decide a pass is due and spawn duplicate overlapping children while an
  // earlier one is still running.
  lastMcpDiscoveryTriggeredAt?: number;
  // Epoch ms of the last pass triggered by an MCP tool actually being
  // INVOKED (authorize.ts), as opposed to the periodic recheck above. Its
  // own field, with its own much shorter window, deliberately: reusing
  // lastMcpDiscoveryTriggeredAt would mean a server first seen two minutes
  // into a session waits out the remaining thirteen before it's ingested,
  // which defeats the point of noticing it at invoke time at all.
  lastMcpInvokeIngestAt?: number;
}

// No fallback: only ever writes inside CLAUDE_PLUGIN_DATA (Claude Code's
// own per-plugin data directory — the officially documented mechanism for
// exactly this). Without it, there is nothing honest to write to — every
// change-signature check just always reports "changed," so ingestion is
// simply attempted fresh on every session rather than caching anything.
function cacheDir(pluginDataDir?: string): string | undefined {
  return pluginDataDir ? path.join(pluginDataDir, 'entity-types') : undefined;
}

// Shared across every concurrently-open Claude Code session on the machine.
// Worst case on a cold-cache race between two sessions is a harmless
// duplicate GET/POST, not corruption.
function cacheFile(pluginDataDir?: string): string | undefined {
  const dir = cacheDir(pluginDataDir);
  return dir ? path.join(dir, 'catalog.json') : undefined;
}

function loadIngestionCache(pluginDataDir?: string): IngestionCacheEntry | undefined {
  const file = cacheFile(pluginDataDir);
  if (!file) return undefined;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return JSON.parse(raw) as IngestionCacheEntry;
  } catch {
    return undefined;
  }
}

function saveIngestionCache(entry: IngestionCacheEntry, pluginDataDir?: string): void {
  const dir = cacheDir(pluginDataDir);
  const file = cacheFile(pluginDataDir);
  if (!dir || !file) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    // Merge onto whatever's already cached (entity-type ids and ingested
    // signatures are written independently, at different points in
    // sessionStart.ts's flow) rather than clobbering one with the other.
    const existing = loadIngestionCache(pluginDataDir) || {};
    fs.writeFileSync(file, JSON.stringify({ ...existing, ...entry }), 'utf8');
  } catch {
    // best effort — a fetch/ingest just happens again next session
  }
}

// A cached entityTypeId that no longer resolves to a real entity type (a
// server-side migration can reassign these ids) fails with this specific
// 404 body: {"key":"RESOURCE.NOT.FOUND","message":"Entity type not found","data":"<id>"}.
// resolveEntityTypeIds' own cache has no TTL and only ever re-fetches when a
// value is MISSING, never when a present value has gone stale — so without
// this, every ingestion call keeps failing against dead ids indefinitely,
// silently (every caller here treats a failure as best-effort and just
// logs it), until someone manually clears CLAUDE_PLUGIN_DATA.
function isEntityTypeNotFoundError(err: unknown): boolean {
  return err instanceof Error && err.message.includes('Entity type not found');
}

// Clears the WHOLE local ingestion cache, not just the three entity-type
// ids. lastMcpDiscoveryTriggeredAt is cleared too, so the very next
// UserPromptSubmit retries immediately rather than waiting out a throttle
// window that's now meaningless. The next resolveEntityTypeIds call (next
// session, or that next throttled recheck) then sees a fully empty cache
// and starts over — this doesn't retry the failed call itself within the
// same pass, but it stops the cache from being permanently stuck on dead
// ids. (What has been ingested is never cached, so there is nothing else to
// go stale: see IngestionCacheEntry.)
function invalidateStaleIngestionCache(pluginDataDir?: string): void {
  saveIngestionCache(
    {
      userEntityTypeId: undefined,
      agentEntityTypeId: undefined,
      mcpServerEntityTypeId: undefined,
      lastMcpDiscoveryTriggeredAt: undefined,
      lastMcpInvokeIngestAt: undefined,
    },
    pluginDataDir,
  );
}

async function ingestionFetch(cfg: RevaConfig, url: string, method: string, body?: unknown): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.ingestionTimeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(cfg.authorization ? { 'X-API-Token': cfg.authorization } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`ingestion API returned HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    return await res.json().catch(() => undefined);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchEntityTypes(cfg: RevaConfig): Promise<EntityTypeRecord[]> {
  const url = `${cfg.ingestionUrl}/policy-store/entity-types`;
  const raw = await ingestionFetch(cfg, url, 'GET');
  return Array.isArray(raw) ? raw : [];
}

// Resolves the entity-type ids ingestion calls need to pass as
// `entityTypeId`, caching them so a normal session start doesn't cost a
// network round-trip once they're known. Falls back to whatever was already
// cached if a fresh fetch fails.
export async function resolveEntityTypeIds(
  cfg: RevaConfig,
  pluginDataDir?: string,
  forceRefresh = false,
): Promise<{ userEntityTypeId?: string; agentEntityTypeId?: string; mcpServerEntityTypeId?: string }> {
  const cached = loadIngestionCache(pluginDataDir);
  // All three must be resolved for the cache to count as fresh — a partial
  // result (e.g. MCPServer missing because it wasn't yet in the catalog on
  // an earlier fetch) keeps retrying on future sessions instead of getting
  // stuck on the same gap forever. The accepted cost: a catalog that
  // genuinely never offers an MCPServer entity type re-fetches on every
  // session rather than caching that absence — one extra lightweight GET,
  // already bounded by ingestionTimeoutMs, not worth more cache complexity
  // to optimize away.
  //
  // forceRefresh (sessionStart.ts, once per session) skips trusting the
  // cache even when it's "complete" — plain and simple proactive refresh,
  // replacing whatever's cached, rather than only reacting after something
  // has already failed against a stale id (see withEntityTypeRetry above
  // for that reactive half, which still matters for callers that don't
  // force-refresh, and for a genuinely new failure mid-session).
  if (!forceRefresh && cached?.userEntityTypeId && cached?.agentEntityTypeId && cached?.mcpServerEntityTypeId) {
    return cached;
  }

  try {
    const types = await fetchEntityTypes(cfg);
    // Matched by name alone — there's exactly one entity type per name in
    // this catalog (no cross-schema duplicates), so a schemaName filter
    // would be unnecessary complexity. Warn (not
    // fail) if that assumption is ever violated, so a silent misresolution
    // at least leaves a trace under REVA_DEBUG=1.
    for (const name of ['User', 'Agent', 'MCPServer']) {
      const matches = types.filter((t) => t.name === name);
      if (matches.length > 1) {
        debugLog(`resolveEntityTypeIds: multiple entity types named "${name}" — using the first (id=${matches[0].id})`);
      }
    }
    const entry: IngestionCacheEntry = {
      userEntityTypeId: types.find((t) => t.name === 'User')?.id,
      agentEntityTypeId: types.find((t) => t.name === 'Agent')?.id,
      mcpServerEntityTypeId: types.find((t) => t.name === 'MCPServer')?.id,
    };

    // A freshly-fetched id that differs from the cached one is a server-side
    // migration. Nothing else needs clearing when that happens: what has been
    // ingested is never cached (ingestUser/ingestAgent re-check live every
    // session, and so does ingestDiscoveredMcpServers), so the very next
    // pass re-ingests into the new store on its own.
    saveIngestionCache(entry, pluginDataDir);
    return entry;
  } catch {
    return cached || {};
  }
}

// Wraps an ingestion call that depends on a possibly-stale cached
// entityTypeId: on the specific "Entity type not found" failure, invalidates
// the whole local ingestion cache (see invalidateStaleIngestionCache's own
// comment for why that's the full cache, not just this one id) and retries
// ONCE with a freshly-resolved id — recovering within this same pass
// instead of only on the next session or the next throttled recheck. Any
// other failure, or a retry that also fails, is re-thrown so the existing
// caller.catch(...) at each call site keeps logging exactly as before —
// this only adds the retry, it doesn't change how a final failure gets
// reported. Never loops: a genuinely broken backend fails at most twice per
// call, not forever.
async function withEntityTypeRetry<T>(
  cfg: RevaConfig,
  pluginDataDir: string | undefined,
  entityTypeId: string,
  idField: 'userEntityTypeId' | 'agentEntityTypeId' | 'mcpServerEntityTypeId',
  attempt: (entityTypeId: string) => Promise<T>,
): Promise<T> {
  try {
    return await attempt(entityTypeId);
  } catch (err) {
    if (!isEntityTypeNotFoundError(err)) throw err;
    invalidateStaleIngestionCache(pluginDataDir);
    const fresh = await resolveEntityTypeIds(cfg, pluginDataDir);
    const freshId = fresh[idField];
    if (!freshId || freshId === entityTypeId) throw err; // nothing new to retry with — surface the original failure
    return await attempt(freshId);
  }
}

async function postEntity(cfg: RevaConfig, entityTypeId: string, entityId: string, attributes: EntityAttribute[]): Promise<void> {
  const url = `${cfg.ingestionUrl}/entity?entityTypeId=${encodeURIComponent(entityTypeId)}`;
  await ingestionFetch(cfg, url, 'POST', { entityId, attributes, parents: [], children: [] });
}

// Shape: PATCH /entity/{entityId}?entityTypeId={id}, body
// {attributeValue: {name, value}, op: "ADD", path: "ATTRIBUTE"}. The
// load-bearing use is User.registeredMachineIds — a genuine Set
// (one User can log in from multiple machines), where a plain overwrite
// would let whichever call lands last clobber what an earlier one already
// recorded, so ADD accumulates instead. Also used to update an existing
// Agent's agentType (see ingestAgent() below) — that one is scalar, not a
// Set, but this ADD-op PATCH is the only way this client writes an
// attribute onto an already-existing entity, so it's reused as-is rather
// than guessing at an "overwrite" shape.
async function addAttributeValue(cfg: RevaConfig, entityTypeId: string, entityId: string, attribute: EntityAttribute): Promise<void> {
  const url = `${cfg.ingestionUrl}/entity/${encodeURIComponent(entityId)}?entityTypeId=${encodeURIComponent(entityTypeId)}`;
  await ingestionFetch(cfg, url, 'PATCH', { attributeValue: attribute, op: 'ADD', path: 'ATTRIBUTE' });
}

// Shape:
//   GET {ingestionUrl}/entity/{entityId}?entityTypeId={id}
//   200 -> a full entity record (id/entityAttributes/createdOn/...) — exists
//   404 or 400 -> not found (some backends return 400 rather than a clean
//                 404 for an unresolvable entityId on this lookup)
// Returns the record when found (an empty object if a 200's body isn't
// JSON — it still exists), undefined when not. Generic over entity type/id —
// the mechanics are identical for User, Agent and MCPServer, only which
// entityTypeId/entityId gets passed differs. Any status/error other than a
// clean 200/404/400 is a genuine failure, not a decision either way —
// thrown, not swallowed here, so the caller can choose how to treat
// "inconclusive".
async function fetchEntity(cfg: RevaConfig, entityTypeId: string, entityId: string): Promise<Record<string, any> | undefined> {
  const url = `${cfg.ingestionUrl}/entity/${encodeURIComponent(entityId)}?entityTypeId=${encodeURIComponent(entityTypeId)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.ingestionTimeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        ...(cfg.authorization ? { 'X-API-Token': cfg.authorization } : {}),
      },
      signal: controller.signal,
    });
    // 404 is the obvious "not found." 400 is also treated as not-found —
    // some backends return it for an unresolvable entityId on this v1
    // lookup rather than a clean 404, and there's nothing else a 400 on a
    // plain GET-by-id could mean here (no request body to be malformed).
    if (res.status === 404 || res.status === 400) return undefined;
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`ingestion GET entity returned HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    const body = await res.json().catch(() => undefined);
    return body && typeof body === 'object' ? body : {};
  } finally {
    clearTimeout(timer);
  }
}

// "Does this entity already exist" — what ingestUser()/ingestAgent() use to
// decide whether to POST a new one. Same throw-on-inconclusive contract as
// fetchEntity.
async function entityExists(cfg: RevaConfig, entityTypeId: string, entityId: string): Promise<boolean> {
  return (await fetchEntity(cfg, entityTypeId, entityId)) !== undefined;
}

// "ClaudeCode" is a constant, not detected — this plugin only ever runs
// inside Claude Code, loaded exclusively through Claude Code's own hook/
// plugin system, so there's no real signal to detect "actually running
// under another host" from inside this codebase: no other host loads this
// plugin in the first place. Exported since context.ts also sends this as
// context.agentType on every evaluation request, not just ingestion's
// Agent.agentType.
export const AGENT_TYPE = 'ClaudeCode';

// GET-then-branch, every session: entityExists() (GET, above) decides
// whether to POST a new User at all — never re-created if one's already
// there. Not found: a single POST creates the User with `active`,
// registeredMachineIds, AND agents already set — no follow-up PATCH
// needed, since there's nothing to accumulate onto yet on a brand-new
// entity. Found: no POST (never re-created), just two PATCH-ADDs — one for
// registeredMachineIds, one for agents — each on its own, since this
// existing User's Sets may already hold values (a different machine, a
// different account) that must be kept, not overwritten (see
// addAttributeValue). Two separate PATCH calls, not one, because the
// wire shape carries exactly one attributeValue per PATCH — there
// is no way to ADD to two different Set attributes in one call.
// Logging in from the same machine/account twice is a harmless repeat ADD
// either way (Set semantics).
//
// agents links this User back to every Agent (account id) it's associated
// with — a Set, deliberately, since one human could in principle be linked
// to more than one Anthropic account over time (a re-auth, a second
// account); value is always cfg.agentId, the same id ingestAgent() below
// uses as the Agent entity's own id.
//
// A third Set attribute, registeredMcpServers, also ends up on this same
// User entity — but via ingestDiscoveredMcpServers() below, not here, since
// discovering MCP server names (mcpDiscovery.ts) is that function's job,
// not this one's.
//
// `active` is only ever sent once, in that creation POST, as "false" —
// this plugin has no basis to vouch for the human behind userEmail, and
// never touches `active` again once a User is found to already exist. A
// human/admin verification flow on the Reva side, not this plugin, is
// what's expected to flip active to true.
//
// On an inconclusive existence check (anything other than a clean
// found/not-found — network error, 5xx, timeout), this deliberately does
// NOT guess "not found": erring toward "assume it might already exist,
// don't risk a duplicate/conflicting create" is safer than a wrong POST,
// and the whole check just runs again next session once the underlying
// problem clears. That means an inconclusive check takes the same
// PATCH-only path as "found" — if the User genuinely doesn't exist yet,
// those PATCHes fail harmlessly (logged, not fatal) and the whole thing
// retries next session same as the rest of this file's best-effort calls.
export async function ingestUser(
  cfg: RevaConfig,
  userEntityTypeId: string,
  userEmail: string,
  machineId: string,
  agentId: string,
  pluginDataDir?: string,
): Promise<void> {
  const exists = await entityExists(cfg, userEntityTypeId, userEmail).catch((err) => {
    debugLog(`ingestUser: existence check failed (assuming exists, skipping create) — ${err}`);
    return true;
  });

  if (!exists) {
    await withEntityTypeRetry(cfg, pluginDataDir, userEntityTypeId, 'userEntityTypeId', (id) =>
      postEntity(cfg, id, userEmail, [
        { name: 'active', value: 'false' },
        { name: 'registeredMachineIds', value: machineId },
        { name: 'agents', value: agentId },
      ]),
    ).catch((err) => debugLog(`ingestUser: POST failed — ${err}`));
  } else {
    await withEntityTypeRetry(cfg, pluginDataDir, userEntityTypeId, 'userEntityTypeId', (id) =>
      addAttributeValue(cfg, id, userEmail, { name: 'registeredMachineIds', value: machineId }),
    ).catch((err) => debugLog(`ingestUser: PATCH registeredMachineIds failed — ${err}`));
    await withEntityTypeRetry(cfg, pluginDataDir, userEntityTypeId, 'userEntityTypeId', (id) =>
      addAttributeValue(cfg, id, userEmail, { name: 'agents', value: agentId }),
    ).catch((err) => debugLog(`ingestUser: PATCH agents failed — ${err}`));
  }
}

// Same GET-then-branch pattern as ingestUser() above, restructured the same
// way: entityExists() (GET) decides whether to POST a new Agent at all —
// never re-created (with a fresh, possibly-stale `user` attribute) if one's
// already there for this account. Not found: a single POST creates the
// Agent with both `user` and agentType already set — no follow-up PATCH
// needed. Found: no POST, just an update of agentType on its own, via the
// same ADD-op PATCH addAttributeValue() also uses for genuine Sets (see its
// own comment) — the only write-an-attribute shape this client uses.
//
// agentType is a scalar, not a Set — Agent's id is the Anthropic
// account id (see deviceId.ts's resolveAgentId), and from this plugin's own
// perspective that account is always talking to Reva through exactly one
// tool, this one, so there's nothing to accumulate: agentType is always
// AGENT_TYPE ("ClaudeCode"), full stop.
//
// userEmail here is only ever sent as an ATTRIBUTE VALUE on the Agent
// entity (a reference back to which human this account belongs to) — this
// never creates, updates, or otherwise writes to the User entity itself
// (ingestUser() above does, separately).
//
// Same inconclusive-check handling as ingestUser(): anything other than a
// clean found/not-found (network error, 5xx, timeout) assumes "exists,"
// taking the same PATCH-only path as a genuine "found" rather than risking
// a wrong POST — the whole check just runs again next session. If the
// Agent genuinely doesn't exist yet, that PATCH fails harmlessly (logged,
// not fatal) and retries next session same as the rest of this file's
// best-effort calls.
export async function ingestAgent(
  cfg: RevaConfig,
  agentEntityTypeId: string,
  agentId: string,
  userEmail: string,
  pluginDataDir?: string,
): Promise<void> {
  const exists = await entityExists(cfg, agentEntityTypeId, agentId).catch((err) => {
    debugLog(`ingestAgent: existence check failed (assuming exists, skipping create) — ${err}`);
    return true;
  });

  if (!exists) {
    await withEntityTypeRetry(cfg, pluginDataDir, agentEntityTypeId, 'agentEntityTypeId', (id) =>
      postEntity(cfg, id, agentId, [
        { name: 'user', value: userEmail },
        { name: 'agentType', value: AGENT_TYPE },
      ]),
    ).catch((err) => debugLog(`ingestAgent: POST failed — ${err}`));
  } else {
    await withEntityTypeRetry(cfg, pluginDataDir, agentEntityTypeId, 'agentEntityTypeId', (id) =>
      addAttributeValue(cfg, id, agentId, { name: 'agentType', value: AGENT_TYPE }),
    ).catch((err) => debugLog(`ingestAgent: PATCH agentType failed — ${err}`));
  }
}

// File-based discovery (mcpDiscovery.ts) replaces the old `claude mcp
// list` shell-out — see that module's own comment for the sources it reads
// (including claude.ai account connectors, on a known lag, and enabled
// built-in capabilities like desktop control) and the one deliberate
// exclusion (plugin-bundled servers — a scope decision, not a technical
// limit). Discovery itself is just a handful of local file reads, so there's
// no reason to throttle it — it runs on every SessionStart.
//
// What this does NOT do is remember what it has already ingested. Each pass
// asks Reva — GET the User, read its registeredMcpServers — and processes
// only the servers missing from it. The store is the source of truth, so
// nothing local can disagree with it: a new auth token pointing at a
// different store, a wipe, a migration or a manual deletion all simply show
// up as "not registered" and are re-ingested on the next pass. (A local
// "already ingested" list is exactly what used to hide the older servers
// after a token change: it kept vouching for a store the plugin was no
// longer talking to.) A steady-state pass costs that one GET and sends
// nothing.
//
// ONLY a server with a known url is ingested at all, period — not PATCHed
// onto registeredMcpServers, not POSTed as a MCPServer entity. By design,
// an entry with no url (a stdio server, an app-provided one
// like claude-desktop/claude-browser/the iOS simulator, an enabled built-in
// capability, or a claude.ai connector only known by name) is never
// ingested — "configured on this machine" is no longer enough on its own;
// RTG must be able to name a real entity, with a real baseUrl, or this
// plugin says nothing about it at all. The authorization side matches: a
// tool call on one of these servers is never sent to RTG either (see
// mapping.ts's skipReason and authorize.ts/authorizePost.ts). Such an entry
// is filtered out before any network call is considered.
//
// Per missing name, in this order: the MCPServer entity is created if it
// does not exist (a GET, then a single POST), and only then is the name
// PATCH-ADDed to registeredMcpServers — so "registered" always implies "the
// entity exists". Not one bulk POST: entities are shared across a tenant, so
// a second user's pass meets entities that already exist, and the bulk
// endpoint is atomic — whether it tolerates a duplicate is unverified, and a
// rejected batch would take the new servers down with it. Checking first
// costs a GET only on a pass that actually registers something. The
// registration is one single-entity PATCH per name, because the bulk PATCH
// silently collapses a Set to a single value (see this file's top comment);
// sequential, because the server side is a read-modify-write.
//
// Failures are per name and need no bookkeeping: a name whose entity or
// registration did not land is simply still missing from Reva, so the next
// pass retries precisely it. An inconclusive read of the User (network
// error, 5xx, timeout) ends the pass without sending anything — it does not
// guess "nothing is registered" and resend everything.
//
// userEntityTypeId/userEmail are optional so a caller that only has
// mcpServerEntityTypeId resolved can still ingest MCPServer entities
// without the User-side registration. With no User to read there is nothing
// to diff against, so every discovered server's entity is checked each pass.
export async function ingestDiscoveredMcpServers(
  cfg: RevaConfig,
  mcpServerEntityTypeId: string,
  cwd: string,
  pluginDataDir?: string,
  userEntityTypeId?: string,
  userEmail?: string,
  discover: (cwd: string) => DiscoveredMcpServer[] = discoverMcpServers,
): Promise<void> {
  const remoteEntries = discover(cwd).filter((entry) => entry.url);
  if (remoteEntries.length === 0) return;

  let missing = remoteEntries;
  if (userEntityTypeId && userEmail) {
    try {
      // A User Reva does not know yet (not found) holds nothing registered.
      const user = await fetchEntity(cfg, userEntityTypeId, userEmail);
      const registered = registeredMcpServersFrom(user?.entityAttributes);
      missing = remoteEntries.filter((entry) => !registered.has(entry.name));
    } catch (err) {
      debugLog(`ingestDiscoveredMcpServers: could not read the User from Reva — skipping this pass rather than guessing — ${err}`);
      return;
    }
  }

  for (const entry of missing) {
    try {
      if (!(await entityExists(cfg, mcpServerEntityTypeId, entry.name))) {
        await withEntityTypeRetry(cfg, pluginDataDir, mcpServerEntityTypeId, 'mcpServerEntityTypeId', (id) =>
          postEntity(cfg, id, entry.name, [
            // entityId is the slug; the human-readable name rides in the
            // description rather than in a displayName attribute of its own:
            // an attribute the MCPServer schema doesn't declare would fail
            // the POST. description is known-good. If the schema does
            // declare displayName, promoting it is a one-line change.
            {
              name: 'description',
              value: entry.displayName ? `MCP server "${entry.displayName}" (${entry.name})` : `MCP server "${entry.name}"`,
            },
            { name: 'transport', value: 'http' },
            { name: 'baseUrl', value: entry.url! },
            { name: 'connectionType', value: 'remote' },
          ]),
        );
      }
      if (userEntityTypeId && userEmail) {
        await withEntityTypeRetry(cfg, pluginDataDir, userEntityTypeId, 'userEntityTypeId', (id) =>
          addAttributeValue(cfg, id, userEmail, { name: 'registeredMcpServers', value: entry.name }),
        );
      }
    } catch (err) {
      debugLog(`ingestDiscoveredMcpServers: "${entry.name}" did not fully land — still missing from Reva, retried next pass — ${err}`);
    }
  }
}

// Reads registeredMcpServers out of a User's entityAttributes. How a Set
// attribute is laid out in that array is not documented here — only scalar
// attributes appear in any fixture — so every plausible layout is accepted:
// one {name, value} entry per member, or one entry whose value is an array,
// a comma-joined string, or a JSON array held in a string. If none is
// recognised, every server just looks unregistered and is re-sent — a Set
// ADD, so idempotent: a little wasteful, never wrong.
function registeredMcpServersFrom(entityAttributes: unknown): Set<string> {
  const names = new Set<string>();
  if (!Array.isArray(entityAttributes)) return names;
  for (const attribute of entityAttributes) {
    if (attribute?.name !== 'registeredMcpServers') continue;
    for (const name of setMembers(attribute.value)) names.add(name);
  }
  return names;
}

function setMembers(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(setMembers);
  if (typeof value !== 'string') return [];
  const text = value.trim();
  if (text.startsWith('[')) {
    try {
      return setMembers(JSON.parse(text));
    } catch {
      // not JSON after all — fall through and read it as a plain value
    }
  }
  return text
    .split(',')
    .map((member) => member.trim())
    .filter((member) => member.length > 0);
}

const MCP_DISCOVERY_RECHECK_INTERVAL_MS = 15 * 60 * 1000;

// True once MCP_DISCOVERY_RECHECK_INTERVAL_MS has passed since the last
// recorded trigger, or if there's never been one. Global per machine — not
// scoped per project/cwd, so a concurrent session's own recent trigger can push out a different
// project's recheck by a few minutes at worst. Same class of imprecision
// this cache already accepts elsewhere ("harmless duplicate, not
// corruption") — the alternative (a per-cwd keyed cache) is real added
// complexity this doesn't seem to warrant yet.
export function isMcpDiscoveryDue(pluginDataDir?: string): boolean {
  const cached = loadIngestionCache(pluginDataDir);
  return Date.now() - (cached?.lastMcpDiscoveryTriggeredAt ?? 0) >= MCP_DISCOVERY_RECHECK_INTERVAL_MS;
}

export function recordMcpDiscoveryTriggered(pluginDataDir?: string): void {
  saveIngestionCache({ lastMcpDiscoveryTriggeredAt: Date.now() }, pluginDataDir);
}

// Invoke-time ingestion (see authorize.ts). Short window, because this only
// fires for a server no discovery pass has recorded yet (see
// mcpIngestionTrigger.ts) — the common case costs one lookup and nothing
// else. The window exists purely so a burst of calls to the same
// still-unknown server can't each spawn their own overlapping child while
// the first one is still running.
const MCP_INVOKE_INGEST_INTERVAL_MS = 60 * 1000;

export function isMcpInvokeIngestDue(pluginDataDir?: string): boolean {
  const cached = loadIngestionCache(pluginDataDir);
  return Date.now() - (cached?.lastMcpInvokeIngestAt ?? 0) >= MCP_INVOKE_INGEST_INTERVAL_MS;
}

export function recordMcpInvokeIngestTriggered(pluginDataDir?: string): void {
  saveIngestionCache({ lastMcpInvokeIngestAt: Date.now() }, pluginDataDir);
}
