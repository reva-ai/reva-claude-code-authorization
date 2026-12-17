"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const strict_1 = __importDefault(require("node:assert/strict"));
const fs = __importStar(require("node:fs"));
const os = __importStar(require("node:os"));
const path = __importStar(require("node:path"));
const node_test_1 = require("node:test");
const ingestionClient_1 = require("../src/ingestionClient");
const baseCfg = {
    rtgUrl: 'https://rtg.test/evaluate',
    pluginVersionUrl: 'https://rtg.test/pdp/ai/access/ai/plugin/version',
    summarizeUrl: 'https://rtg.test/pdp/ai/access/ai/trace/summarize',
    authorization: 'eval-token',
    agentId: 'aa-bb-cc-dd-ee-ff',
    timeoutMs: 1000,
    ingestionUrl: 'https://rtg.test/ingestion/v2',
    ingestionTimeoutMs: 1000,
    modelContext: true,
};
async function withFetch(impl, fn) {
    const original = globalThis.fetch;
    globalThis.fetch = impl;
    try {
        return await fn();
    }
    finally {
        globalThis.fetch = original;
    }
}
function withTempDir(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reva-governance-ingest-'));
    return Promise.resolve(fn(dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}
// Matches a real entity-types response — every
// entity type shares schemaName "CodingAgent" (the single Cedar namespace).
// resolveEntityTypeIds matches by `name` alone (see its own comment), so
// schemaName here is just realistic fixture data, not something asserted
// on. The unrelated "SubAgent" entry confirms matching-by-name doesn't grab
// the wrong id when other entity types are present in the response.
const entityTypesResponse = [
    { id: 'user-type-id', name: 'User', schemaName: 'CodingAgent' },
    { id: 'agent-type-id', name: 'Agent', schemaName: 'CodingAgent' },
    { id: 'mcp-type-id', name: 'MCPServer', schemaName: 'CodingAgent' },
    { id: 'subagent-type-id', name: 'SubAgent', schemaName: 'CodingAgent' },
];
(0, node_test_1.test)('resolveEntityTypeIds fetches and picks the right ids by name alone, including User', async () => {
    await withTempDir(async (dir) => {
        let requestedUrl;
        let headers;
        const ids = await withFetch((async (url, opts) => {
            requestedUrl = url;
            headers = opts.headers;
            return new Response(JSON.stringify(entityTypesResponse), { status: 200 });
        }), () => (0, ingestionClient_1.resolveEntityTypeIds)(baseCfg, dir));
        strict_1.default.equal(ids.userEntityTypeId, 'user-type-id');
        strict_1.default.equal(ids.agentEntityTypeId, 'agent-type-id');
        strict_1.default.equal(ids.mcpServerEntityTypeId, 'mcp-type-id');
        strict_1.default.equal(requestedUrl, 'https://rtg.test/ingestion/v2/policy-store/entity-types');
        strict_1.default.equal(headers?.['X-API-Token'], 'eval-token');
    });
});
(0, node_test_1.test)('resolveEntityTypeIds caches after the first successful fetch — no second network call', async () => {
    await withTempDir(async (dir) => {
        let fetchCount = 0;
        const fetchOnce = (async () => {
            fetchCount++;
            return new Response(JSON.stringify(entityTypesResponse), { status: 200 });
        });
        await withFetch(fetchOnce, () => (0, ingestionClient_1.resolveEntityTypeIds)(baseCfg, dir));
        strict_1.default.equal(fetchCount, 1);
        // Second call should hit the cache, not fetch again — a fetch that
        // throws here would prove the cache wasn't used.
        const second = await withFetch((async () => {
            throw new Error('should not be called — cache should have been used');
        }), () => (0, ingestionClient_1.resolveEntityTypeIds)(baseCfg, dir));
        strict_1.default.equal(second.agentEntityTypeId, 'agent-type-id');
    });
});
(0, node_test_1.test)('resolveEntityTypeIds(forceRefresh=true) re-fetches and replaces the cache even when it was already complete', async () => {
    await withTempDir(async (dir) => {
        fs.mkdirSync(path.join(dir, 'entity-types'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'entity-types', 'catalog.json'), 
        // A fully "complete" cache — the plain (non-forced) path would trust
        // this and never call fetch at all.
        JSON.stringify({ userEntityTypeId: 'old-user-id', agentEntityTypeId: 'old-agent-id', mcpServerEntityTypeId: 'old-mcp-id' }), 'utf8');
        let fetchCount = 0;
        const result = await withFetch((async () => {
            fetchCount++;
            return new Response(JSON.stringify(entityTypesResponse), { status: 200 });
        }), () => (0, ingestionClient_1.resolveEntityTypeIds)(baseCfg, dir, true));
        strict_1.default.equal(fetchCount, 1); // fetched despite a complete cache being present
        strict_1.default.equal(result.userEntityTypeId, 'user-type-id'); // the fresh id, not the old cached one
        const cache = JSON.parse(fs.readFileSync(path.join(dir, 'entity-types', 'catalog.json'), 'utf8'));
        strict_1.default.equal(cache.userEntityTypeId, 'user-type-id'); // replaced on disk too, not just the return value
    });
});
(0, node_test_1.test)('resolveEntityTypeIds(forceRefresh=true) falls back to the old cache if the forced fetch itself fails', async () => {
    await withTempDir(async (dir) => {
        fs.mkdirSync(path.join(dir, 'entity-types'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'entity-types', 'catalog.json'), JSON.stringify({ userEntityTypeId: 'old-user-id', agentEntityTypeId: 'old-agent-id', mcpServerEntityTypeId: 'old-mcp-id' }), 'utf8');
        const result = await withFetch((async () => new Response('server error', { status: 500 })), () => (0, ingestionClient_1.resolveEntityTypeIds)(baseCfg, dir, true));
        // Best-effort: a failed forced refresh degrades to the old (possibly
        // stale) cache rather than leaving the session with nothing at all.
        strict_1.default.equal(result.userEntityTypeId, 'old-user-id');
    });
});
(0, node_test_1.test)('resolveEntityTypeIds retries on the next call if MCPServer was missing from an earlier fetch', async () => {
    await withTempDir(async (dir) => {
        let fetchCount = 0;
        // First fetch's response is missing MCPServer entirely (e.g. not yet in
        // the catalog) — Agent resolves fine, but the cache must not be treated
        // as "done" just because that one is present.
        const responseWithoutMcpServer = entityTypesResponse.filter((t) => t.name !== 'MCPServer');
        await withFetch((async () => {
            fetchCount++;
            return new Response(JSON.stringify(responseWithoutMcpServer), { status: 200 });
        }), () => (0, ingestionClient_1.resolveEntityTypeIds)(baseCfg, dir));
        strict_1.default.equal(fetchCount, 1);
        // A later session, once MCPServer is actually in the catalog, must
        // re-fetch rather than getting stuck on the first, incomplete result.
        const second = await withFetch((async () => {
            fetchCount++;
            return new Response(JSON.stringify(entityTypesResponse), { status: 200 });
        }), () => (0, ingestionClient_1.resolveEntityTypeIds)(baseCfg, dir));
        strict_1.default.equal(fetchCount, 2);
        strict_1.default.equal(second.mcpServerEntityTypeId, 'mcp-type-id');
        // And now that MCPServer resolved, a third call should finally use the cache.
        const third = await withFetch((async () => {
            throw new Error('should not be called — cache should now be complete');
        }), () => (0, ingestionClient_1.resolveEntityTypeIds)(baseCfg, dir));
        strict_1.default.equal(third.mcpServerEntityTypeId, 'mcp-type-id');
    });
});
(0, node_test_1.test)('resolveEntityTypeIds falls back to cache when a later fetch would fail', async () => {
    await withTempDir(async (dir) => {
        await withFetch((async () => new Response(JSON.stringify(entityTypesResponse), { status: 200 })), () => (0, ingestionClient_1.resolveEntityTypeIds)(baseCfg, dir));
        // Cache is warm — a failing network must not throw; return the cached ids.
        const result = await withFetch((async () => {
            throw new Error('ECONNREFUSED');
        }), () => (0, ingestionClient_1.resolveEntityTypeIds)(baseCfg, dir));
        strict_1.default.equal(result.agentEntityTypeId, 'agent-type-id');
        strict_1.default.equal(result.mcpServerEntityTypeId, 'mcp-type-id');
    });
});
// Every mock fetch below dispatches on opts.method, since ingestUser() makes
// at most 3 calls in one run, all v2: not found -> GET + POST, with
// registeredMachineIds and agents both embedded directly in the create body
// (no follow-up PATCH needed — nothing to accumulate onto yet on a
// brand-new entity); found -> GET + PATCH (registeredMachineIds) + PATCH
// (agents), each on its own (must accumulate onto whatever that existing
// entity already has — one attributeValue per PATCH, so two Sets means two
// calls).
function methodOf(opts) {
    return opts?.method || 'GET';
}
(0, node_test_1.test)('ingestUser: GET 404 (not found) creates the User with active, registeredMachineIds AND agents in one POST — no follow-up PATCH', async () => {
    await withTempDir(async () => {
        const calls = [];
        await withFetch((async (url, opts) => {
            const method = methodOf(opts);
            calls.push({ method, url, body: opts?.body ? JSON.parse(opts.body) : undefined });
            if (method === 'GET')
                return new Response(undefined, { status: 404 });
            return new Response(undefined, { status: 200 });
        }), () => (0, ingestionClient_1.ingestUser)(baseCfg, 'user-type-id', 'alice@example.com', 'machine-123', 'agent-abc'));
        strict_1.default.equal(calls.length, 2); // GET + POST only — no separate PATCH
        strict_1.default.equal(calls[0].method, 'GET');
        strict_1.default.equal(calls[0].url, 'https://rtg.test/ingestion/v2/entity/alice%40example.com?entityTypeId=user-type-id');
        strict_1.default.equal(calls[1].method, 'POST');
        strict_1.default.equal(calls[1].url, 'https://rtg.test/ingestion/v2/entity?entityTypeId=user-type-id');
        strict_1.default.deepEqual(calls[1].body, {
            entityId: 'alice@example.com',
            attributes: [
                { name: 'active', value: 'false' },
                { name: 'registeredMachineIds', value: 'machine-123' },
                { name: 'agents', value: 'agent-abc' },
            ],
            parents: [],
            children: [],
        });
    });
});
(0, node_test_1.test)('ingestUser: GET 400 is also treated as not-found (creates the User), not just 404', async () => {
    await withTempDir(async () => {
        const calls = [];
        await withFetch((async (_url, opts) => {
            const method = methodOf(opts);
            if (method === 'GET')
                return new Response(undefined, { status: 400 });
            calls.push({ method });
            return new Response(undefined, { status: 200 });
        }), () => (0, ingestionClient_1.ingestUser)(baseCfg, 'user-type-id', 'alice@example.com', 'machine-123', 'agent-abc'));
        strict_1.default.deepEqual(calls, [{ method: 'POST' }]); // POST only — no separate PATCH
    });
});
(0, node_test_1.test)('ingestUser: if the create POST itself fails after a confirmed not-found GET, there is no PATCH fallback — self-heals next session', async () => {
    await withTempDir(async () => {
        const calls = [];
        await withFetch((async (_url, opts) => {
            const method = methodOf(opts);
            if (method === 'GET')
                return new Response(undefined, { status: 404 });
            calls.push({ method });
            return new Response('conflict', { status: 409 });
        }), () => (0, ingestionClient_1.ingestUser)(baseCfg, 'user-type-id', 'alice@example.com', 'machine-123', 'agent-abc'));
        // No fallback PATCH after a failed create — the next session's GET will
        // find the User still missing and retry the whole POST again.
        strict_1.default.deepEqual(calls, [{ method: 'POST' }]);
    });
});
(0, node_test_1.test)('ingestUser: a POST failing with "Entity type not found" resets the whole local ingestion cache, not just the entity-type ids', async () => {
    await withTempDir(async (dir) => {
        fs.mkdirSync(path.join(dir, 'entity-types'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'entity-types', 'catalog.json'), JSON.stringify({
            userEntityTypeId: 'stale-user-id',
            agentEntityTypeId: 'stale-agent-id',
            mcpServerEntityTypeId: 'stale-mcp-id',
            lastMcpDiscoveryTriggeredAt: Date.now(),
        }), 'utf8');
        await withFetch((async (_url, opts) => {
            if (methodOf(opts) === 'GET')
                return new Response(undefined, { status: 404 });
            return new Response(JSON.stringify({ key: 'RESOURCE.NOT.FOUND', message: 'Entity type not found', data: 'stale-user-id' }), { status: 404 });
        }), () => (0, ingestionClient_1.ingestUser)(baseCfg, 'stale-user-id', 'alice@example.com', 'machine-123', 'agent-abc', dir));
        // The recheck throttle goes with the ids: the next UserPromptSubmit
        // retries immediately instead of waiting out a window that is now
        // meaningless.
        const cache = JSON.parse(fs.readFileSync(path.join(dir, 'entity-types', 'catalog.json'), 'utf8'));
        strict_1.default.equal(cache.userEntityTypeId, undefined);
        strict_1.default.equal(cache.agentEntityTypeId, undefined);
        strict_1.default.equal(cache.mcpServerEntityTypeId, undefined);
        strict_1.default.equal(cache.lastMcpDiscoveryTriggeredAt, undefined);
    });
});
// This is the actual recovery behavior: not just "the cache
// gets cleared for next time" (the test above), but a successful retry
// within this SAME call, once a fresh id is available.
(0, node_test_1.test)('ingestUser: a POST failing with "Entity type not found" retries once, within the same call, using a freshly-resolved id', async () => {
    await withTempDir(async (dir) => {
        fs.mkdirSync(path.join(dir, 'entity-types'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'entity-types', 'catalog.json'), JSON.stringify({ userEntityTypeId: 'stale-user-id', agentEntityTypeId: 'stale-agent-id', mcpServerEntityTypeId: 'stale-mcp-id' }), 'utf8');
        const postEntityTypeIdsUsed = [];
        await withFetch((async (url, opts) => {
            if (url.includes('/policy-store/entity-types')) {
                return new Response(JSON.stringify(entityTypesResponse), { status: 200 }); // the real, current ids
            }
            if (methodOf(opts) === 'GET')
                return new Response(undefined, { status: 404 }); // existence check: not found -> POST
            const entityTypeId = new URLSearchParams(url.split('?')[1]).get('entityTypeId');
            postEntityTypeIdsUsed.push(entityTypeId);
            if (entityTypeId === 'stale-user-id') {
                return new Response(JSON.stringify({ key: 'RESOURCE.NOT.FOUND', message: 'Entity type not found', data: 'stale-user-id' }), { status: 404 });
            }
            return new Response(undefined, { status: 201 }); // the retry, with the fresh id, succeeds
        }), () => (0, ingestionClient_1.ingestUser)(baseCfg, 'stale-user-id', 'alice@example.com', 'machine-123', 'agent-abc', dir));
        // First attempt used the stale id and failed; the retry used the
        // freshly-resolved id (from entityTypesResponse) and succeeded — both
        // within this one ingestUser() call, not a second separate invocation.
        strict_1.default.deepEqual(postEntityTypeIdsUsed, ['stale-user-id', 'user-type-id']);
        const cache = JSON.parse(fs.readFileSync(path.join(dir, 'entity-types', 'catalog.json'), 'utf8'));
        strict_1.default.equal(cache.userEntityTypeId, 'user-type-id'); // cache now holds the fresh id — not cleared, not still stale
    });
});
(0, node_test_1.test)('ingestUser: a POST failing for an unrelated reason does not invalidate the entity-type cache', async () => {
    await withTempDir(async (dir) => {
        fs.mkdirSync(path.join(dir, 'entity-types'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'entity-types', 'catalog.json'), JSON.stringify({ userEntityTypeId: 'real-user-id', agentEntityTypeId: 'real-agent-id', mcpServerEntityTypeId: 'real-mcp-id' }), 'utf8');
        await withFetch((async (_url, opts) => {
            if (methodOf(opts) === 'GET')
                return new Response(undefined, { status: 404 });
            return new Response('conflict', { status: 409 });
        }), () => (0, ingestionClient_1.ingestUser)(baseCfg, 'real-user-id', 'alice@example.com', 'machine-123', 'agent-abc', dir));
        const cache = JSON.parse(fs.readFileSync(path.join(dir, 'entity-types', 'catalog.json'), 'utf8'));
        strict_1.default.equal(cache.userEntityTypeId, 'real-user-id'); // untouched — a 409 isn't a stale-id signal
    });
});
(0, node_test_1.test)('ingestUser: GET 200 (already exists) skips creation — PATCHes registeredMachineIds and agents, never touches active', async () => {
    await withTempDir(async () => {
        const calls = [];
        await withFetch((async (url, opts) => {
            const method = methodOf(opts);
            calls.push({ method, url, body: opts?.body ? JSON.parse(opts.body) : undefined });
            if (method === 'GET') {
                return new Response(JSON.stringify({
                    id: 'entity-1',
                    entityType: null,
                    source: 'API',
                    ownerStoreId: 'store-1',
                    entityAttributes: [{ name: 'active', value: 'false' }],
                    createdOn: '2026-01-01T00:00:00Z',
                    updatedOn: '2026-01-01T00:00:00Z',
                    name: 'alice@example.com',
                }), { status: 200 });
            }
            return new Response(undefined, { status: 200 });
        }), () => (0, ingestionClient_1.ingestUser)(baseCfg, 'user-type-id', 'alice@example.com', 'machine-123', 'agent-abc'));
        strict_1.default.equal(calls.length, 3); // GET + PATCH (registeredMachineIds) + PATCH (agents) — no POST
        strict_1.default.equal(calls[0].method, 'GET');
        strict_1.default.equal(calls[1].method, 'PATCH');
        strict_1.default.deepEqual(calls[1].body, {
            attributeValue: { name: 'registeredMachineIds', value: 'machine-123' },
            op: 'ADD',
            path: 'ATTRIBUTE',
        });
        strict_1.default.equal(calls[2].method, 'PATCH');
        strict_1.default.deepEqual(calls[2].body, {
            attributeValue: { name: 'agents', value: 'agent-abc' },
            op: 'ADD',
            path: 'ATTRIBUTE',
        });
        strict_1.default.ok(!calls.some((c) => c.body && JSON.stringify(c.body).includes('active')));
    });
});
(0, node_test_1.test)('ingestUser: an inconclusive existence check (network failure) skips creation but still attempts both PATCHes', async () => {
    await withTempDir(async () => {
        const calls = [];
        await withFetch((async (_url, opts) => {
            const method = methodOf(opts);
            if (method === 'GET')
                throw new Error('ECONNREFUSED');
            calls.push({ method });
            return new Response(undefined, { status: 200 });
        }), () => (0, ingestionClient_1.ingestUser)(baseCfg, 'user-type-id', 'alice@example.com', 'machine-123', 'agent-abc'));
        strict_1.default.equal(calls.some((c) => c.method === 'POST'), false);
        strict_1.default.equal(calls.filter((c) => c.method === 'PATCH').length, 2);
    });
});
(0, node_test_1.test)('ingestUser: a real 500 from the existence check is also treated as inconclusive, not "not found"', async () => {
    await withTempDir(async () => {
        const calls = [];
        await withFetch((async (_url, opts) => {
            const method = methodOf(opts);
            if (method === 'GET')
                return new Response('server error', { status: 500 });
            calls.push({ method });
            return new Response(undefined, { status: 200 });
        }), () => (0, ingestionClient_1.ingestUser)(baseCfg, 'user-type-id', 'alice@example.com', 'machine-123', 'agent-abc'));
        strict_1.default.equal(calls.some((c) => c.method === 'POST'), false);
        strict_1.default.equal(calls.filter((c) => c.method === 'PATCH').length, 2);
    });
});
(0, node_test_1.test)('ingestAgent: GET 404 (not found) creates the Agent with user AND agentType in one POST — no follow-up PATCH', async () => {
    await withTempDir(async () => {
        const calls = [];
        await withFetch((async (url, opts) => {
            const method = methodOf(opts);
            calls.push({ method, url, body: opts?.body ? JSON.parse(opts.body) : undefined });
            if (method === 'GET')
                return new Response(undefined, { status: 404 });
            return new Response(undefined, { status: 200 });
        }), () => (0, ingestionClient_1.ingestAgent)(baseCfg, 'agent-type-id', 'aa-bb-cc-dd-ee-ff', 'alice@example.com'));
        strict_1.default.equal(calls.length, 2); // GET + POST only — no separate PATCH
        strict_1.default.equal(calls[0].method, 'GET');
        strict_1.default.equal(calls[0].url, 'https://rtg.test/ingestion/v2/entity/aa-bb-cc-dd-ee-ff?entityTypeId=agent-type-id');
        strict_1.default.equal(calls[1].method, 'POST');
        strict_1.default.equal(calls[1].url, 'https://rtg.test/ingestion/v2/entity?entityTypeId=agent-type-id');
        strict_1.default.deepEqual(calls[1].body, {
            entityId: 'aa-bb-cc-dd-ee-ff',
            attributes: [
                { name: 'user', value: 'alice@example.com' },
                { name: 'agentType', value: 'ClaudeCode' },
            ],
            parents: [],
            children: [],
        });
    });
});
(0, node_test_1.test)('ingestAgent: GET 200 (already exists) skips creation — only PATCHes agentType', async () => {
    await withTempDir(async () => {
        const calls = [];
        await withFetch((async (_url, opts) => {
            const method = methodOf(opts);
            if (method === 'GET') {
                return new Response(JSON.stringify({
                    id: 'entity-1',
                    entityType: null,
                    source: 'API',
                    ownerStoreId: 'store-1',
                    entityAttributes: [],
                    createdOn: '2026-01-01T00:00:00Z',
                    updatedOn: '2026-01-01T00:00:00Z',
                    name: 'aa-bb-cc-dd-ee-ff',
                }), { status: 200 });
            }
            calls.push({ method });
            return new Response(undefined, { status: 200 });
        }), () => (0, ingestionClient_1.ingestAgent)(baseCfg, 'agent-type-id', 'aa-bb-cc-dd-ee-ff', 'alice@example.com'));
        strict_1.default.deepEqual(calls, [{ method: 'PATCH' }]); // no POST
    });
});
(0, node_test_1.test)('ingestAgent never targets the User entity type — only Agent, across the GET/POST/PATCH it makes', async () => {
    await withTempDir(async () => {
        const entityTypeIdsUsed = new Set();
        await withFetch((async (url, opts) => {
            const params = new URLSearchParams(url.split('?')[1]);
            entityTypeIdsUsed.add(params.get('entityTypeId'));
            if (methodOf(opts) === 'GET')
                return new Response(undefined, { status: 404 });
            return new Response(undefined, { status: 200 });
        }), () => (0, ingestionClient_1.ingestAgent)(baseCfg, 'agent-type-id', 'aa-bb-cc-dd-ee-ff', 'alice@example.com'));
        strict_1.default.deepEqual([...entityTypeIdsUsed], ['agent-type-id']);
    });
});
(0, node_test_1.test)('ingestAgent: if the create POST itself fails after a confirmed not-found GET, there is no PATCH fallback — self-heals next session', async () => {
    await withTempDir(async () => {
        const calls = [];
        await withFetch((async (_url, opts) => {
            const method = methodOf(opts);
            if (method === 'GET')
                return new Response(undefined, { status: 404 });
            calls.push({ method });
            return new Response('already exists', { status: 409 });
        }), () => (0, ingestionClient_1.ingestAgent)(baseCfg, 'agent-type-id', 'aa-bb-cc-dd-ee-ff', 'alice@example.com'));
        // No fallback PATCH after a failed create — the next session's GET will
        // find the Agent (created concurrently, or not) and PATCH from there.
        strict_1.default.deepEqual(calls, [{ method: 'POST' }]);
    });
});
(0, node_test_1.test)('ingestAgent: a POST failing with "Entity type not found" invalidates the cached entity-type ids too', async () => {
    await withTempDir(async (dir) => {
        fs.mkdirSync(path.join(dir, 'entity-types'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'entity-types', 'catalog.json'), JSON.stringify({ userEntityTypeId: 'stale-user-id', agentEntityTypeId: 'stale-agent-id', mcpServerEntityTypeId: 'stale-mcp-id' }), 'utf8');
        await withFetch((async (_url, opts) => {
            if (methodOf(opts) === 'GET')
                return new Response(undefined, { status: 404 });
            return new Response(JSON.stringify({ key: 'RESOURCE.NOT.FOUND', message: 'Entity type not found', data: 'stale-agent-id' }), { status: 404 });
        }), () => (0, ingestionClient_1.ingestAgent)(baseCfg, 'stale-agent-id', 'aa-bb-cc-dd-ee-ff', 'alice@example.com', dir));
        const cache = JSON.parse(fs.readFileSync(path.join(dir, 'entity-types', 'catalog.json'), 'utf8'));
        strict_1.default.equal(cache.userEntityTypeId, undefined);
        strict_1.default.equal(cache.agentEntityTypeId, undefined);
        strict_1.default.equal(cache.mcpServerEntityTypeId, undefined);
    });
});
(0, node_test_1.test)('ingestAgent: an inconclusive existence check skips creation but still attempts the agentType PATCH', async () => {
    await withTempDir(async () => {
        const calls = [];
        await withFetch((async (_url, opts) => {
            const method = methodOf(opts);
            if (method === 'GET')
                throw new Error('ECONNREFUSED');
            calls.push({ method });
            return new Response(undefined, { status: 200 });
        }), () => (0, ingestionClient_1.ingestAgent)(baseCfg, 'agent-type-id', 'aa-bb-cc-dd-ee-ff', 'alice@example.com'));
        strict_1.default.equal(calls.some((c) => c.method === 'POST'), false);
        strict_1.default.equal(calls.some((c) => c.method === 'PATCH'), true);
    });
});
// ingestDiscoveredMcpServers takes an injectable `discover` function in
// place of the old raw-CLI-string-to-parse callback — mcpDiscovery.ts's own
// tests cover turning real files into DiscoveredMcpServer[]; these only
// exercise what happens with that list once discovered.
function discovering(entries) {
    return () => entries;
}
function fakeReva(options = {}) {
    const registered = [...(options.registered ?? [])];
    const entities = new Set(options.entities ?? []);
    const failPostFor = new Set(options.failPostFor ?? []);
    const failPatchFor = new Set(options.failPatchFor ?? []);
    const calls = [];
    const trace = [];
    const fetchImpl = (async (url, opts) => {
        const method = methodOf(opts);
        const parsed = new URL(String(url));
        const body = opts?.body ? JSON.parse(opts.body) : undefined;
        calls.push({ method, url: String(url), body });
        const kind = parsed.searchParams.get('entityTypeId') === 'user-type-id' ? 'user' : 'mcp';
        const entityId = decodeURIComponent(parsed.pathname.split('/').pop() ?? '');
        if (method === 'GET') {
            trace.push(`GET ${kind} ${entityId}`);
            if (kind === 'user') {
                if (options.user === 'missing')
                    return new Response(undefined, { status: 404 });
                if (options.user === 'down')
                    return new Response('server error', { status: 500 });
                const entityAttributes = 'userEntityAttributes' in options
                    ? options.userEntityAttributes
                    : registered.map((value) => ({ name: 'registeredMcpServers', value }));
                return new Response(JSON.stringify({ id: entityId, entityAttributes }), { status: 200 });
            }
            return entities.has(entityId)
                ? new Response(JSON.stringify({ id: entityId, entityAttributes: [] }), { status: 200 })
                : new Response(undefined, { status: 404 });
        }
        if (method === 'POST') {
            trace.push(`POST mcp ${body.entityId}`);
            if (failPostFor.has(body.entityId))
                return new Response('server error', { status: 500 });
            entities.add(body.entityId);
            return new Response(undefined, { status: 200 });
        }
        // PATCH — a registeredMcpServers ADD on the User.
        const value = body.attributeValue.value;
        trace.push(`PATCH user +${value}`);
        if (failPatchFor.has(value))
            return new Response('server error', { status: 500 });
        if (!registered.includes(value))
            registered.push(value);
        return new Response(undefined, { status: 200 });
    });
    return { fetch: fetchImpl, calls, trace, entities, registered, failPostFor, failPatchFor };
}
const USER_GET = 'GET user alice@example.com';
const remote = (name) => ({ name, url: `https://${name}.example.com/mcp` });
// One ingestion pass, called the way ingestMcpServers.ts calls it.
function runPass(dir, entries, withUser = true) {
    return (0, ingestionClient_1.ingestDiscoveredMcpServers)(baseCfg, 'mcp-type-id', dir, dir, withUser ? 'user-type-id' : undefined, withUser ? 'alice@example.com' : undefined, discovering(entries));
}
(0, node_test_1.test)('a new store holding none of them gets every discovered server — a stale local cache can no longer hide the older ones', async () => {
    await withTempDir(async (dir) => {
        // What an older build left behind: a cache insisting server-a/b/c were
        // already ingested.
        fs.mkdirSync(path.join(dir, 'entity-types'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'entity-types', 'catalog.json'), JSON.stringify({ knownMcpServerNames: ['server-a', 'server-b', 'server-c'] }), 'utf8');
        // The store the current auth token points at has none of them.
        const reva = fakeReva();
        await withFetch(reva.fetch, () => runPass(dir, ['server-a', 'server-b', 'server-c', 'server-d'].map(remote)));
        strict_1.default.deepEqual(reva.registered, ['server-a', 'server-b', 'server-c', 'server-d']);
        strict_1.default.deepEqual([...reva.entities].sort(), ['server-a', 'server-b', 'server-c', 'server-d']);
    });
});
(0, node_test_1.test)('everything already registered costs one read of the User and nothing else', async () => {
    await withTempDir(async (dir) => {
        const reva = fakeReva({ registered: ['server-a', 'server-b'] });
        await withFetch(reva.fetch, () => runPass(dir, [remote('server-a'), remote('server-b')]));
        strict_1.default.deepEqual(reva.trace, [USER_GET]);
    });
});
(0, node_test_1.test)('only the servers missing from the User are processed — creating the entity first, then registering it', async () => {
    await withTempDir(async (dir) => {
        const reva = fakeReva({ registered: ['server-a', 'server-b'], entities: ['server-a', 'server-b'] });
        await withFetch(reva.fetch, () => runPass(dir, ['server-a', 'server-b', 'server-c'].map(remote)));
        // The entity POST lands before the registration, so "registered" always
        // implies "the entity exists".
        strict_1.default.deepEqual(reva.trace, [USER_GET, 'GET mcp server-c', 'POST mcp server-c', 'PATCH user +server-c']);
    });
});
(0, node_test_1.test)('an MCPServer entity another user already created is not POSTed again — only this User registers it', async () => {
    await withTempDir(async (dir) => {
        const reva = fakeReva({ entities: ['server-a'] });
        await withFetch(reva.fetch, () => runPass(dir, [remote('server-a')]));
        strict_1.default.deepEqual(reva.trace, [USER_GET, 'GET mcp server-a', 'PATCH user +server-a']);
    });
});
(0, node_test_1.test)('a name whose entity cannot be created is not registered, and does not hold back the others', async () => {
    await withTempDir(async (dir) => {
        const reva = fakeReva({ failPostFor: ['bad-server'] });
        await withFetch(reva.fetch, () => runPass(dir, ['good-server', 'bad-server', 'other-server'].map(remote)));
        strict_1.default.deepEqual(reva.registered, ['good-server', 'other-server']);
        strict_1.default.ok(!reva.trace.includes('PATCH user +bad-server'), 'registered without an entity behind it');
    });
});
(0, node_test_1.test)('a failed registration is retried on the next pass — only the PATCH, since the entity already landed', async () => {
    await withTempDir(async (dir) => {
        const reva = fakeReva({ failPatchFor: ['bad-server'] });
        const entries = ['good-server', 'bad-server'].map(remote);
        await withFetch(reva.fetch, () => runPass(dir, entries));
        strict_1.default.deepEqual(reva.registered, ['good-server']);
        strict_1.default.ok(reva.entities.has('bad-server'), 'the entity is independent of the failed PATCH and still lands');
        // Nothing remembered locally — the next pass simply sees what Reva holds.
        reva.failPatchFor.clear();
        reva.trace.length = 0;
        await withFetch(reva.fetch, () => runPass(dir, entries));
        strict_1.default.deepEqual(reva.trace, [USER_GET, 'GET mcp bad-server', 'PATCH user +bad-server']);
        strict_1.default.deepEqual(reva.registered, ['good-server', 'bad-server']);
    });
});
(0, node_test_1.test)('an inconclusive read of the User ingests nothing this pass — it does not guess and resend everything', async () => {
    await withTempDir(async (dir) => {
        const reva = fakeReva({ user: 'down' });
        await withFetch(reva.fetch, () => runPass(dir, [remote('server-a')]));
        strict_1.default.deepEqual(reva.trace, [USER_GET]);
    });
});
(0, node_test_1.test)('a User Reva does not know yet counts as having nothing registered', async () => {
    await withTempDir(async (dir) => {
        const reva = fakeReva({ user: 'missing' });
        await withFetch(reva.fetch, () => runPass(dir, [remote('server-a')]));
        strict_1.default.deepEqual(reva.registered, ['server-a']);
    });
});
// The Set attribute's wire shape is not documented in this repo — only a
// scalar attribute appears in any fixture — so every plausible shape is
// accepted rather than assuming one.
const registeredSetShapes = [
    [
        'one attribute entry per value',
        [
            { name: 'registeredMcpServers', value: 'server-a' },
            { name: 'registeredMcpServers', value: 'server-b' },
        ],
    ],
    ['one entry holding an array', [{ name: 'registeredMcpServers', value: ['server-a', 'server-b'] }]],
    ['one entry holding a comma-joined string', [{ name: 'registeredMcpServers', value: 'server-a, server-b' }]],
    ['one entry holding a JSON array string', [{ name: 'registeredMcpServers', value: '["server-a","server-b"]' }]],
];
for (const [label, userEntityAttributes] of registeredSetShapes) {
    (0, node_test_1.test)(`registeredMcpServers returned as ${label} is understood — nothing is re-sent`, async () => {
        await withTempDir(async (dir) => {
            const reva = fakeReva({ userEntityAttributes });
            await withFetch(reva.fetch, () => runPass(dir, [remote('server-a'), remote('server-b')]));
            strict_1.default.deepEqual(reva.trace, [USER_GET]);
        });
    });
}
(0, node_test_1.test)('another attribute that happens to hold a server name is not mistaken for registeredMcpServers', async () => {
    await withTempDir(async (dir) => {
        const reva = fakeReva({ userEntityAttributes: [{ name: 'registeredMachineIds', value: 'server-a' }] });
        await withFetch(reva.fetch, () => runPass(dir, [remote('server-a')]));
        strict_1.default.ok(reva.trace.includes('PATCH user +server-a'));
    });
});
for (const [label, userEntityAttributes] of [
    ['absent', undefined],
    ['not an array', 'unexpected'],
]) {
    (0, node_test_1.test)(`if the User's attributes come back ${label}, every server is re-sent — idempotent, never silently skipped`, async () => {
        await withTempDir(async (dir) => {
            const reva = fakeReva({ userEntityAttributes, entities: ['server-a'] });
            await withFetch(reva.fetch, () => runPass(dir, [remote('server-a')]));
            strict_1.default.ok(reva.trace.includes('PATCH user +server-a'));
        });
    });
}
(0, node_test_1.test)('without userEntityTypeId/userEmail only the MCPServer entity is ensured — the User is never read or patched', async () => {
    await withTempDir(async (dir) => {
        const reva = fakeReva();
        await withFetch(reva.fetch, () => runPass(dir, [remote('server-a')], false));
        strict_1.default.deepEqual(reva.trace, ['GET mcp server-a', 'POST mcp server-a']);
    });
});
(0, node_test_1.test)('a no-url entry alongside a real remote one is ignored — only the remote one is processed', async () => {
    await withTempDir(async (dir) => {
        const reva = fakeReva();
        await withFetch(reva.fetch, () => runPass(dir, [{ name: 'claude-desktop', url: undefined }, remote('remote-server')]));
        strict_1.default.deepEqual(reva.registered, ['remote-server']);
        strict_1.default.ok(!reva.trace.some((t) => t.includes('claude-desktop')));
    });
});
(0, node_test_1.test)('registration is one PATCH per name on the SINGLE entity endpoint, and the entity is a single POST — never a bulk call', async () => {
    await withTempDir(async (dir) => {
        const reva = fakeReva();
        await withFetch(reva.fetch, () => runPass(dir, [{ name: 'claude.ai Gmail', url: 'https://gmailmcp.googleapis.com/mcp/v1' }]));
        // The bulk PATCH endpoint does not honour op:"ADD" as a Set append:
        // several ADD ops in one request leave the attribute holding one value.
        const patch = reva.calls.find((c) => c.method === 'PATCH');
        strict_1.default.ok(patch.url.includes('/entity/alice%40example.com?entityTypeId=user-type-id'));
        strict_1.default.deepEqual(patch.body, {
            op: 'ADD',
            path: 'ATTRIBUTE',
            attributeValue: { name: 'registeredMcpServers', value: 'claude.ai Gmail' },
        });
        const post = reva.calls.find((c) => c.method === 'POST');
        strict_1.default.ok(post.url.includes('/entity?entityTypeId=mcp-type-id'));
        strict_1.default.deepEqual(post.body, {
            entityId: 'claude.ai Gmail',
            attributes: [
                { name: 'description', value: 'MCP server "claude.ai Gmail"' },
                { name: 'transport', value: 'http' },
                { name: 'baseUrl', value: 'https://gmailmcp.googleapis.com/mcp/v1' },
                { name: 'connectionType', value: 'remote' },
            ],
            parents: [],
            children: [],
        });
        strict_1.default.ok(reva.calls.every((c) => !c.url.includes('/entity/bulk')));
    });
});
(0, node_test_1.test)('a pass writes nothing to the local cache — there is no record of what was ingested to go stale', async () => {
    await withTempDir(async (dir) => {
        const reva = fakeReva();
        await withFetch(reva.fetch, () => runPass(dir, [remote('server-a')]));
        strict_1.default.equal(fs.existsSync(path.join(dir, 'entity-types', 'catalog.json')), false);
    });
});
(0, node_test_1.test)('ingestDiscoveredMcpServers: an MCPServer POST failing with "Entity type not found" retries once, within the same call, with the fresh id', async () => {
    await withTempDir(async (dir) => {
        fs.mkdirSync(path.join(dir, 'entity-types'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'entity-types', 'catalog.json'), JSON.stringify({ userEntityTypeId: 'user-type-id', agentEntityTypeId: 'agent-type-id', mcpServerEntityTypeId: 'stale-mcp-id' }), 'utf8');
        const postEntityTypeIdsUsed = [];
        await withFetch((async (url, opts) => {
            if (url.includes('/policy-store/entity-types')) {
                return new Response(JSON.stringify(entityTypesResponse), { status: 200 });
            }
            const entityTypeId = new URLSearchParams(url.split('?')[1]).get('entityTypeId');
            if (methodOf(opts) === 'GET')
                return new Response(undefined, { status: 404 }); // the entity does not exist yet
            postEntityTypeIdsUsed.push(entityTypeId);
            if (entityTypeId === 'stale-mcp-id') {
                return new Response(JSON.stringify({ key: 'RESOURCE.NOT.FOUND', message: 'Entity type not found', data: 'stale-mcp-id' }), { status: 404 });
            }
            return new Response(undefined, { status: 201 }); // the retry, with the fresh id, succeeds
        }), () => (0, ingestionClient_1.ingestDiscoveredMcpServers)(baseCfg, 'stale-mcp-id', dir, dir, undefined, undefined, discovering([{ name: 'claude.ai Gmail', url: 'https://gmailmcp.googleapis.com/mcp/v1' }])));
        strict_1.default.deepEqual(postEntityTypeIdsUsed, ['stale-mcp-id', 'mcp-type-id']);
        const cache = JSON.parse(fs.readFileSync(path.join(dir, 'entity-types', 'catalog.json'), 'utf8'));
        strict_1.default.equal(cache.mcpServerEntityTypeId, 'mcp-type-id'); // fresh id persisted, not stale, not cleared
    });
});
// This is the actual failure mode: a server-side
// migration reassigns entity-type ids, the plugin's cache still
// holds the old ones, and every ingestion call starts failing with this
// exact 404 shape until something invalidates the cache.
(0, node_test_1.test)('ingestDiscoveredMcpServers: a call failing with "Entity type not found" invalidates the cached entity-type ids', async () => {
    await withTempDir(async (dir) => {
        fs.mkdirSync(path.join(dir, 'entity-types'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'entity-types', 'catalog.json'), JSON.stringify({
            userEntityTypeId: 'stale-user-id',
            agentEntityTypeId: 'stale-agent-id',
            mcpServerEntityTypeId: 'stale-mcp-id',
        }), 'utf8');
        await withFetch((async () => new Response(JSON.stringify({ key: 'RESOURCE.NOT.FOUND', message: 'Entity type not found', data: 'stale-user-id' }), { status: 404 })), () => (0, ingestionClient_1.ingestDiscoveredMcpServers)(baseCfg, 'stale-mcp-id', dir, dir, 'stale-user-id', 'alice@example.com', discovering([{ name: 'my-remote-server', url: 'https://my-remote-server.example.com/mcp' }])));
        const cache = JSON.parse(fs.readFileSync(path.join(dir, 'entity-types', 'catalog.json'), 'utf8'));
        strict_1.default.equal(cache.userEntityTypeId, undefined);
        strict_1.default.equal(cache.agentEntityTypeId, undefined);
        strict_1.default.equal(cache.mcpServerEntityTypeId, undefined);
    });
});
(0, node_test_1.test)('ingestDiscoveredMcpServers runs discovery fresh every call — no throttle, unlike the old CLI-based poll', async () => {
    await withTempDir(async (dir) => {
        let discoverCalls = 0;
        const discover = () => {
            discoverCalls += 1;
            return [];
        };
        await withFetch((async () => new Response(undefined, { status: 200 })), async () => {
            await (0, ingestionClient_1.ingestDiscoveredMcpServers)(baseCfg, 'mcp-type-id', dir, dir, undefined, undefined, discover);
            await (0, ingestionClient_1.ingestDiscoveredMcpServers)(baseCfg, 'mcp-type-id', dir, dir, undefined, undefined, discover);
        });
        strict_1.default.equal(discoverCalls, 2);
    });
});
// A no-url entry — stdio, an app-provided server like claude-desktop or
// claude-browser, an enabled built-in capability, or a claude.ai connector
// only known by name — is never ingested at all any more: not PATCHed onto
// registeredMcpServers, not POSTed as a MCPServer entity, regardless of
// whether the caller even supplied userEntityTypeId/userEmail. It is
// filtered out before any network call would have been considered.
(0, node_test_1.test)('ingestDiscoveredMcpServers never ingests a no-url entry — no network call, even with userEntityTypeId/userEmail given', async () => {
    await withTempDir(async (dir) => {
        let fetchCalled = false;
        await withFetch((async () => {
            fetchCalled = true;
            return new Response(undefined, { status: 200 });
        }), () => (0, ingestionClient_1.ingestDiscoveredMcpServers)(baseCfg, 'mcp-type-id', dir, dir, 'user-type-id', 'alice@example.com', discovering([{ name: 'claude-browser', url: undefined }])));
        strict_1.default.equal(fetchCalled, false);
        // Nothing was ever attempted, so there's nothing new to persist either —
        // the cache file is never even written on a pass like this.
        strict_1.default.equal(fs.existsSync(path.join(dir, 'entity-types', 'catalog.json')), false);
    });
});
(0, node_test_1.test)('ingestDiscoveredMcpServers makes no call at all for a stdio server — no registeredMcpServers PATCH, no MCPServer entity', async () => {
    await withTempDir(async (dir) => {
        const calls = [];
        await withFetch((async (_url, opts) => {
            calls.push({ method: methodOf(opts), body: opts?.body ? JSON.parse(opts.body) : undefined });
            return new Response(undefined, { status: 200 });
        }), () => (0, ingestionClient_1.ingestDiscoveredMcpServers)(baseCfg, 'mcp-type-id', dir, dir, 'user-type-id', 'alice@example.com', discovering([{ name: 'my-local-server', url: undefined }])));
        strict_1.default.equal(calls.length, 0);
    });
});
(0, node_test_1.test)('ingestDiscoveredMcpServers without userEntityTypeId/userEmail never attempts registeredMcpServers at all — existing callers are unaffected', async () => {
    await withTempDir(async (dir) => {
        const patchCalls = [];
        await withFetch((async (_url, opts) => {
            if (methodOf(opts) === 'PATCH')
                patchCalls.push(opts);
            return new Response(undefined, { status: 200 });
        }), () => (0, ingestionClient_1.ingestDiscoveredMcpServers)(baseCfg, 'mcp-type-id', dir, dir, undefined, undefined, discovering([{ name: 'claude.ai Gmail', url: 'https://gmailmcp.googleapis.com/mcp/v1' }])));
        strict_1.default.equal(patchCalls.length, 0);
    });
});
(0, node_test_1.test)('with no pluginDataDir, nothing persists — no fallback to a home-directory dotfile', async () => {
    const homeRevaGovernance = path.join(os.homedir(), '.reva-governance');
    const existedBefore = fs.existsSync(homeRevaGovernance);
    // ingestUser()/ingestAgent() have no local cache at all anymore — their
    // GET existence check is the live source of truth every time, with or
    // without a pluginDataDir — so there's nothing to test for either of
    // them here. Only resolveEntityTypeIds() still has a local cache.
    let fetchCount = 0;
    const fetchImpl = (async () => {
        fetchCount++;
        return new Response(JSON.stringify(entityTypesResponse), { status: 200 });
    });
    const first = await withFetch(fetchImpl, () => (0, ingestionClient_1.resolveEntityTypeIds)(baseCfg, undefined));
    strict_1.default.equal(first.agentEntityTypeId, 'agent-type-id'); // still resolves for this call...
    const second = await withFetch(fetchImpl, () => (0, ingestionClient_1.resolveEntityTypeIds)(baseCfg, undefined));
    strict_1.default.equal(second.agentEntityTypeId, 'agent-type-id');
    // ...but a genuine second network fetch happened — nothing was cached
    // without a pluginDataDir to cache it in.
    strict_1.default.equal(fetchCount, 2);
    strict_1.default.equal(fs.existsSync(homeRevaGovernance), existedBefore);
});
(0, node_test_1.test)('isMcpDiscoveryDue is true with no pluginDataDir, and true when nothing has ever been recorded', async () => {
    await withTempDir(async (dir) => {
        strict_1.default.equal((0, ingestionClient_1.isMcpDiscoveryDue)(undefined), true);
        strict_1.default.equal((0, ingestionClient_1.isMcpDiscoveryDue)(dir), true);
    });
});
(0, node_test_1.test)('recordMcpDiscoveryTriggered makes isMcpDiscoveryDue false immediately afterward', async () => {
    await withTempDir(async (dir) => {
        (0, ingestionClient_1.recordMcpDiscoveryTriggered)(dir);
        strict_1.default.equal((0, ingestionClient_1.isMcpDiscoveryDue)(dir), false);
    });
});
(0, node_test_1.test)('isMcpDiscoveryDue is true again once the recheck interval has elapsed', async () => {
    await withTempDir(async (dir) => {
        fs.mkdirSync(path.join(dir, 'entity-types'), { recursive: true });
        // Hand-write an already-elapsed trigger time, matching this cache
        // file's own convention, rather than sleeping out a real 15-minute
        // window in a test.
        fs.writeFileSync(path.join(dir, 'entity-types', 'catalog.json'), JSON.stringify({ lastMcpDiscoveryTriggeredAt: Date.now() - 16 * 60 * 1000 }), 'utf8');
        strict_1.default.equal((0, ingestionClient_1.isMcpDiscoveryDue)(dir), true);
    });
});
(0, node_test_1.test)('recordMcpDiscoveryTriggered merges onto the cache rather than clobbering other fields', async () => {
    await withTempDir(async (dir) => {
        fs.mkdirSync(path.join(dir, 'entity-types'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'entity-types', 'catalog.json'), JSON.stringify({ mcpServerEntityTypeId: 'mcp-type-id' }), 'utf8');
        (0, ingestionClient_1.recordMcpDiscoveryTriggered)(dir);
        const cache = JSON.parse(fs.readFileSync(path.join(dir, 'entity-types', 'catalog.json'), 'utf8'));
        strict_1.default.equal(cache.mcpServerEntityTypeId, 'mcp-type-id');
        strict_1.default.ok(typeof cache.lastMcpDiscoveryTriggeredAt === 'number');
    });
});
