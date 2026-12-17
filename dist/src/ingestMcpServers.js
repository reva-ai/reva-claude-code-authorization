"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const config_1 = require("./config");
const debug_1 = require("./debug");
const ingestionClient_1 = require("./ingestionClient");
const mcpDiscovery_1 = require("./mcpDiscovery");
const identity_1 = require("./identity");
const mcpServerIdentity_1 = require("./mcpServerIdentity");
const runtimeScope_1 = require("./runtimeScope");
// MCP server discovery — deliberately split out from sessionStart.ts's own
// blocking User/Agent ingestion (see the comment there) and run as a
// detached child process instead. Discovery itself (mcpDiscovery.ts) is now
// just a handful of local file reads, genuinely fast — but *ingesting* what
// it finds still means a network call to Reva per newly-discovered server
// (a PATCH onto the User entity, and often a POST for the MCPServer entity
// itself), sequentially, one server at a time. On a session with several
// new servers that's still the least bounded part of ingestion, and not
// something any known policy needs before a session can proceed. By the
// time this process starts, sessionStart.js has already exited, so however
// long this takes, or however it fails, cannot block a session again.
//
// cwd arrives via REVA_SESSION_CWD (set by the spawning sessionStart.ts)
// rather than stdin — this process has no hook input of its own to read.
async function main() {
    if ((0, runtimeScope_1.skipOutsideCodeScope)())
        return;
    const pluginDataDir = process.env.CLAUDE_PLUGIN_DATA;
    const cwd = process.env.REVA_SESSION_CWD || process.cwd();
    // What this pass ingests: everything discovery finds, PLUS the server whose
    // tool just got invoked, when the PreToolUse path spawned us with one.
    //
    // That addition was the whole point of ingest-on-invoke: discovery reads
    // config files, so it structurally CANNOT see an app-provided server —
    // Claude_Browser, claude-in-chrome, the iOS simulator — or a plugin's own
    // bundled server. Those exist only as evidence in a tool name. These never
    // have a url, though, and ingestDiscoveredMcpServers() now ignores any
    // entry without one entirely (see its own comment) — so this addition no
    // longer changes what gets ingested. It still matters for the identity
    // cache below: recording the name there, with no url (the same answer a
    // cache miss would give), is what tells the invoke-time trigger a pass has
    // already seen this server, so it stops spawning one per minute of use.
    const invoked = process.env.REVA_INVOKED_MCP_SERVER?.trim();
    const discovered = (0, mcpDiscovery_1.discoverMcpServers)(cwd);
    const withInvoked = !invoked || discovered.some((entry) => entry.name === invoked)
        ? discovered
        : [...discovered, { name: invoked, displayName: invoked, url: undefined }];
    if (withInvoked !== discovered) {
        (0, debug_1.debugLog)(`ingestMcpServers: including invoked-but-undiscoverable server "${invoked}"`);
    }
    const discover = () => withInvoked;
    // Rebuild the identity map FIRST, before anything that can fail on config
    // or network — this is what lets the PreToolUse path resolve
    // mcp__<uuid>__<tool> to a real slug and url (for a claude.ai connector),
    // and mcp__<name>__<tool> to a real url too (for anything file-based
    // discovery just found). Deliberately done here, in this detached child,
    // rather than in the hook itself: the desktop session files the connector
    // half reads are ~0.5-1 MB each (they embed full tool schemas), which has
    // no business on a blocking authorization path. Unconditional and
    // independent of Reva config — a machine with no valid token at all still
    // gets correct names (and a correct skip decision) in its local audit
    // trail.
    try {
        (0, mcpServerIdentity_1.refreshMcpServerIdentityCache)(pluginDataDir, withInvoked);
    }
    catch (err) {
        (0, debug_1.debugLog)(`ingestMcpServers: MCP server identity refresh failed — continuing (${err?.message || String(err)})`);
    }
    try {
        const cfg = (0, config_1.loadConfig)();
        const userEmail = (0, identity_1.resolveUserEmail)();
        const { userEntityTypeId, mcpServerEntityTypeId } = await (0, ingestionClient_1.resolveEntityTypeIds)(cfg, pluginDataDir);
        if (!mcpServerEntityTypeId) {
            (0, debug_1.debugLog)('ingestMcpServers: skipped — could not resolve MCPServer entity type id');
        }
        else {
            // userEntityTypeId/userEmail are passed through so the pass can read
            // the User's registeredMcpServers from Reva, and PATCH-ADD every
            // server missing from it — undefined userEntityTypeId (couldn't be
            // resolved above) skips the User side entirely, still ingests the
            // MCPServer entities themselves.
            await (0, ingestionClient_1.ingestDiscoveredMcpServers)(cfg, mcpServerEntityTypeId, cwd, pluginDataDir, userEntityTypeId, userEmail, discover).catch((err) => (0, debug_1.debugLog)(`ingestMcpServers: ingest discovered MCP servers failed — ${err}`));
        }
    }
    catch (err) {
        (0, debug_1.debugLog)(`ingestMcpServers: unexpected error — continuing (${err?.message || String(err)})`);
    }
    process.exit(0);
}
main().catch(() => process.exit(0));
