// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import assert from 'node:assert/strict'
import { start } from '../../engine/index.ts'
import type { JsonValue } from '../../engine/index.ts'
import { mem0Sim } from './sim.ts'

let checks = 0

function check(name: string, fn: () => void): void {
  fn()
  checks += 1
  process.stdout.write(`  ok   ${String(checks).padStart(2, '0')} ${name}\n`)
}

async function postJson(
  url: string,
  payload: JsonValue,
): Promise<{ status: number; body: Record<string, JsonValue> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return { status: res.status, body: (await res.json()) as Record<string, JsonValue> }
}

function idsOf(body: Record<string, JsonValue>): string[] {
  const results = body.results as Array<{ id: string }>
  return results.map((r) => r.id)
}

export async function selftest(fixtureRoot: string): Promise<void> {
  const started = await start(mem0Sim, { port: 0, fixtureRoot, fixture: 'v1' })
  try {
    const base = started.endpoint

    // 1. Legacy v1 fixture backwards compatibility & exact memoryJson shape (mem0_wc_bytes = 193).
    const v1List = await postJson(`${base}/v3/memories/`, {
      filters: { user_id: 'integ-user' },
    })
    check('legacy v1 fixture returns 3 memories with unchanged JSON byte size', () => {
      assert.equal(v1List.status, 200)
      assert.deepEqual(idsOf(v1List.body), ['mem-alpha', 'mem-beta', 'mem-gamma'])
      const beta = (v1List.body.results as Array<Record<string, JsonValue>>)[1]
      assert.ok(beta !== undefined)
      assert.deepEqual(Object.keys(beta).sort(), [
        'created_at',
        'id',
        'memory',
        'metadata',
        'updated_at',
      ])
      const rendered = JSON.stringify(beta, null, 2)
      assert.equal(Buffer.byteLength(rendered, 'utf8'), 193)
    })

    // 2. Multi-scope + compound predicates + pagination links in an isolated run.
    const run = `${base}/_run/scope`
    const resetRes = await postJson(`${run}/reset`, { world: { tables: {} } })
    assert.equal(resetRes.status, 200)

    const seed = await fetch(`${run}/_world/rows`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        memories: [
          {
            id: 'm-user',
            userId: 'u1',
            memory: 'deploy plan for user',
            metadataJson: { topic: 'ops' },
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
            score: 0.9,
          },
          {
            id: 'm-agent',
            agentId: 'a1',
            memory: 'deploy plan for agent',
            metadataJson: { topic: 'ops' },
            createdAt: '2026-01-02T00:00:00Z',
            updatedAt: '2026-01-02T00:00:00Z',
            score: 0.95,
          },
          {
            id: 'm-run',
            runId: 'r1',
            memory: 'deploy plan for run',
            metadataJson: { topic: 'ops' },
            createdAt: '2026-01-03T00:00:00Z',
            updatedAt: '2026-01-03T00:00:00Z',
            score: 0.85,
          },
          {
            id: 'm-both',
            userId: 'u1',
            agentId: 'a1',
            memory: 'deploy plan shared user and agent',
            metadataJson: { topic: 'ops' },
            createdAt: '2026-01-04T00:00:00Z',
            updatedAt: '2026-01-04T00:00:00Z',
            score: 0.92,
          },
          {
            id: 'm-u2',
            userId: 'u2',
            runId: 'r1',
            memory: 'deploy plan other user same run',
            metadataJson: { topic: 'ops' },
            createdAt: '2026-01-05T00:00:00Z',
            updatedAt: '2026-01-05T00:00:00Z',
            score: 0.7,
          },
        ],
      }),
    })
    assert.equal(seed.status, 200, await seed.text())

    // Single scope: user_id, agent_id, run_id on both list and search.
    const byUser = await postJson(`${run}/v3/memories/`, { filters: { user_id: 'u1' } })
    const byAgent = await postJson(`${run}/v3/memories/`, { filters: { agent_id: 'a1' } })
    const byRun = await postJson(`${run}/v3/memories/`, { filters: { run_id: 'r1' } })
    check('listMemories honors user_id, agent_id, and run_id independently', () => {
      assert.deepEqual(idsOf(byUser.body), ['m-user', 'm-both'])
      assert.deepEqual(idsOf(byAgent.body), ['m-agent', 'm-both'])
      assert.deepEqual(idsOf(byRun.body), ['m-run', 'm-u2'])
    })

    const searchAgent = await postJson(`${run}/v3/memories/search/`, {
      query: 'deploy',
      filters: { agent_id: 'a1' },
      threshold: 0.93,
      top_k: 5,
    })
    const searchRun = await postJson(`${run}/v3/memories/search/`, {
      query: 'deploy',
      filters: { run_id: 'r1' },
      top_k: 1,
    })
    check('searchMemories honors agent_id and run_id with threshold and top_k', () => {
      assert.deepEqual(idsOf(searchAgent.body), ['m-agent'])
      assert.deepEqual(idsOf(searchRun.body), ['m-run'])
    })

    // Compound predicates: flat multi-key AND, explicit AND, explicit OR.
    const flatCompound = await postJson(`${run}/v3/memories/`, {
      filters: { user_id: 'u1', agent_id: 'a1' },
    })
    const explicitAnd = await postJson(`${run}/v3/memories/`, {
      filters: { AND: [{ user_id: 'u2' }, { run_id: 'r1' }] },
    })
    const explicitOr = await postJson(`${run}/v3/memories/search/`, {
      query: 'deploy',
      filters: { OR: [{ agent_id: 'a1' }, { run_id: 'r1' }] },
      top_k: 10,
    })
    check('compound predicates (flat multi-key, AND, OR) work on list and search', () => {
      assert.deepEqual(idsOf(flatCompound.body), ['m-both'])
      assert.deepEqual(idsOf(explicitAnd.body), ['m-u2'])
      assert.deepEqual(idsOf(explicitOr.body), ['m-agent', 'm-both', 'm-run', 'm-u2'])
    })

    // Negative tests: wrong scope, empty filters, invalid filters -> 400.
    const wrongAgent = await postJson(`${run}/v3/memories/`, { filters: { agent_id: 'none' } })
    const emptyFilters = await postJson(`${run}/v3/memories/`, { filters: {} })
    const unknownKey = await postJson(`${run}/v3/memories/`, { filters: { org_id: 'x' } })
    const badType = await postJson(`${run}/v3/memories/`, { filters: 'u1' })
    const emptyAnd = await postJson(`${run}/v3/memories/`, { filters: { AND: [] } })
    const deepFilter = await postJson(`${run}/v3/memories/`, {
      filters: {
        AND: [
          {
            AND: [
              {
                AND: [
                  {
                    AND: [
                      {
                        AND: [
                          {
                            AND: [
                              {
                                AND: [{ AND: [{ AND: [{ user_id: 'u1' }] }] }],
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    })
    const wideFilter = await postJson(`${run}/v3/memories/`, {
      filters: {
        OR: Array.from({ length: 65 }, (_, i) => ({ user_id: `u${String(i)}` })),
      },
    })
    check('negative scope and malformed/deep/wide filters behave accurately', () => {
      assert.equal(wrongAgent.status, 200)
      assert.deepEqual(idsOf(wrongAgent.body), [])
      assert.equal(emptyFilters.status, 200)
      assert.deepEqual(idsOf(emptyFilters.body), [])
      assert.equal(unknownKey.status, 400)
      assert.equal(badType.status, 400)
      assert.equal(emptyAnd.status, 400)
      assert.equal(deepFilter.status, 400)
      assert.equal(wideFilter.status, 400)
    })

    // Non-positive or malformed pagination params return 400 (no endless empty pages).
    for (const qs of ['page_size=0', 'page=0', 'page_size=-2', 'page=abc']) {
      const badPage = await postJson(`${run}/v3/memories/?${qs}`, {
        filters: { user_id: 'u1' },
      })
      check(`invalid pagination query ${qs} returns 400`, () => {
        assert.equal(badPage.status, 400)
      })
    }

    // 3. Pagination with page_size=2 over 5 rows in one scope: verify next & previous with runPrefix.
    const pageSeed = await fetch(`${run}/_world/rows`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        memories: ['p1', 'p2', 'p3', 'p4', 'p5'].map((id) => ({
          id,
          agentId: 'paged-agent',
          memory: `item ${id}`,
          metadataJson: {},
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          score: 0.8,
        })),
      }),
    })
    assert.equal(pageSeed.status, 200)

    const bodyFilter = { filters: { agent_id: 'paged-agent' } }
    const p1 = await postJson(`${run}/v3/memories/?page=1&page_size=2`, bodyFilter)
    const p2 = await postJson(String(p1.body.next), bodyFilter)
    const p3 = await postJson(String(p2.body.next), bodyFilter)
    const backToP1 = await postJson(String(p2.body.previous), bodyFilter)
    check('listMemories populates run-prefixed next and previous links across 3 pages', () => {
      assert.deepEqual(idsOf(p1.body), ['p1', 'p2'])
      assert.equal(p1.body.previous, null)
      assert.equal(p1.body.next, `${run}/v3/memories/?page=2&page_size=2`)
      assert.deepEqual(idsOf(p2.body), ['p3', 'p4'])
      assert.equal(p2.body.previous, `${run}/v3/memories/?page=1&page_size=2`)
      assert.equal(p2.body.next, `${run}/v3/memories/?page=3&page_size=2`)
      assert.deepEqual(idsOf(p3.body), ['p5'])
      assert.equal(p3.body.previous, `${run}/v3/memories/?page=2&page_size=2`)
      assert.equal(p3.body.next, null)
      assert.deepEqual(idsOf(backToP1.body), ['p1', 'p2'])
    })

    // Query-based _run and _tenant selectors are preserved across next/previous links.
    const qpReset = await postJson(`${base}/reset`, {
      run: 'qrun',
      tenants: ['alice'],
      world: { tables: {} },
    })
    assert.equal(qpReset.status, 200)
    const qpSeed = await fetch(`${base}/_world/rows?_run=qrun&_tenant=alice`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        memories: ['q1', 'q2', 'q3'].map((id) => ({
          id,
          runId: 'run-q',
          memory: `query-scoped ${id}`,
          metadataJson: {},
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          score: 0.8,
        })),
      }),
    })
    assert.equal(qpSeed.status, 200)
    const qpFilter = { filters: { run_id: 'run-q' } }
    const qp1 = await postJson(`${base}/v3/memories/?_run=qrun&_tenant=alice&page_size=2`, qpFilter)
    const qp2 = await postJson(String(qp1.body.next), qpFilter)
    const qpBack = await postJson(String(qp2.body.previous), qpFilter)
    check('pagination links preserve _run and _tenant query selectors', () => {
      assert.deepEqual(idsOf(qp1.body), ['q1', 'q2'])
      assert.ok(String(qp1.body.next).includes('_run=qrun'))
      assert.ok(String(qp1.body.next).includes('_tenant=alice'))
      assert.deepEqual(idsOf(qp2.body), ['q3'])
      assert.ok(String(qp2.body.previous).includes('_run=qrun'))
      assert.ok(String(qp2.body.previous).includes('_tenant=alice'))
      assert.deepEqual(idsOf(qpBack.body), ['q1', 'q2'])
    })

    process.stdout.write(`mem0 selftest: ${String(checks)} checks passed\n`)
  } finally {
    await started.close()
  }
}
