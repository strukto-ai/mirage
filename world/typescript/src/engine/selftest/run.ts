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

import { runFaultTests } from './faults.ts'
import { runHoldTests } from './holds.ts'
import { runClockTests } from './clock.ts'
import { runProfileTests } from './profile.ts'
import { runRangeTests } from './range.ts'
import { runRequestTests } from './requests.ts'
import { runRowsTests } from './rows.ts'
import { runSnapshotTests } from './snapshot.ts'
import { runLifecycleTests } from './runs.ts'
import { runWorldTests } from './worlds.ts'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createConnection } from 'node:net'
import type { ChildProcessByStdio } from 'node:child_process'
import type { Readable } from 'node:stream'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ANNOUNCE_RE } from '../announce.ts'
import { HEALTH_PATH, KEEP_ALIVE_TIMEOUT_MS } from '../http.ts'
import { clearTenants, untenanted } from '../clear.ts'
import { SCHEMA_PIN, schemaDigest, writeFixture } from '../fixture.ts'
import { unroutedLine } from '../unrouted.ts'
import { SeedError } from '../errors.ts'
import { tablesOf } from '../schema.ts'
import { seedFixture } from '../seed.ts'
import { all, insert, open, select } from '../sql.ts'
import { rstripSlash, stripSlash } from '../slash.ts'
import * as core from '@struktoai/mirage-core/utils/slash'
import type { JsonValue } from '../types.ts'
import { PACKAGE, TSX } from '../../paths.ts'
import { FIXTURES } from './sim.ts'

const HERE = dirname(fileURLToPath(import.meta.url))

let checks = 0

function check(name: string, ok: boolean, detail = ''): void {
  checks += 1
  const line = `  ${ok ? 'ok  ' : 'FAIL'} ${String(checks).padStart(2, '0')} ${name}`
  process.stdout.write(detail === '' ? `${line}\n` : `${line}  [${detail}]\n`)
  if (!ok) throw new Error(`selftest failed: ${name} ${detail}`)
}

function eq(name: string, got: JsonValue, want: JsonValue): void {
  const a = JSON.stringify(got)
  const b = JSON.stringify(want)
  check(name, a === b, a === b ? a : `got ${a} want ${b}`)
}

interface Sim {
  child: ChildProcessByStdio<null, Readable, Readable>
  endpoint: string
  stderr: () => string
}

async function launch(env: Record<string, string> = {}, argv: string[] = []): Promise<Sim> {
  const child = spawn(
    TSX,
    [
      join(HERE, 'main.ts'),
      '--port',
      '0',
      ...(argv.includes('--fixture-root') ? [] : ['--fixture-root', FIXTURES]),
      ...argv,
    ],
    { cwd: PACKAGE, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } },
  )
  let err = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d: string) => {
    err += d
  })
  const first = await new Promise<string>((ok, bad) => {
    let out = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d: string) => {
      out += d
      const nl = out.indexOf('\n')
      if (nl !== -1) ok(out.slice(0, nl))
    })
    child.on('exit', (code) => {
      bad(new Error(`sim exited ${String(code)} before announcing\n${err}`))
    })
  })
  check('announce line matches ANNOUNCE_RE', ANNOUNCE_RE.test(first), first)
  return { child, endpoint: first.split('=').slice(1).join('='), stderr: () => err }
}

// The Keep-Alive header, read off the wire. It is hop-by-hop, so whether a
// fetch surfaces it is the client's business; what the server SENDS is the
// fact under test.
function keepAliveHeader(endpoint: string): Promise<string> {
  const { hostname, port } = new URL(endpoint)
  return new Promise((resolve, reject) => {
    let raw = ''
    const sock = createConnection({ host: hostname, port: Number(port) }, () => {
      sock.write(
        `GET ${HEALTH_PATH} HTTP/1.1\r\nHost: ${hostname}\r\nConnection: keep-alive\r\n\r\n`,
      )
    })
    sock.setEncoding('utf8')
    sock.on('error', reject)
    sock.on('data', (chunk: string) => {
      raw += chunk
      const end = raw.indexOf('\r\n\r\n')
      if (end === -1) return
      sock.destroy()
      const line = raw
        .slice(0, end)
        .split('\r\n')
        .find((l) => l.toLowerCase().startsWith('keep-alive:'))
      resolve(line === undefined ? '' : line.slice('keep-alive:'.length).trim())
    })
  })
}

interface CallOpts {
  method?: string
  body?: JsonValue
  run?: string
  tenant?: string
  // Address the run through the URL instead of the header, which is the only
  // spelling a mount handing its base URL to an SDK can actually use.
  runInPath?: string
}

async function call(
  sim: Sim,
  path: string,
  opts: CallOpts = {},
): Promise<{ status: number; json: JsonValue }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (opts.run !== undefined) headers['x-simworld-run'] = opts.run
  if (opts.tenant !== undefined) headers['x-simworld-tenant'] = opts.tenant
  const prefix = opts.runInPath === undefined ? '' : `/_run/${opts.runInPath}`
  const res = await fetch(`${sim.endpoint}${prefix}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  })
  const text = await res.text()
  return { status: res.status, json: text === '' ? null : (JSON.parse(text) as JsonValue) }
}

function titles(payload: JsonValue): string[] {
  const cards = (payload as { cards: { title: string }[] }).cards
  return cards.map((c) => c.title)
}

function rowsOf(payload: JsonValue, tenant: string): JsonValue {
  const seeded = (payload as { seeded: { tenant: string; rows: JsonValue }[] }).seeded
  const hit = seeded.find((s) => s.tenant === tenant)
  return hit === undefined ? null : hit.rows
}

// What `select` reads back is what was written: a TEXT byte for byte (a
// leading U+FEFF and a NUL included), a BIGINT as a bigint ordered by its
// number, a BOOLEAN as a boolean, an empty BLOB as an empty array, and the
// columns in the schema's order.
function sqlRoundTrip(): void {
  const db = open(':memory:')
  db.exec(
    'CREATE TABLE "Row" ("id" INTEGER, "text" TEXT, "big" BIGINT, "flag" BOOLEAN, "data" BLOB)',
  )
  const text = '\uFEFFfirst\u0000line'
  insert(db, 'Row', { id: 1, text, big: 1000000000000000000n, flag: true, data: new Uint8Array(0) })
  insert(db, 'Row', { id: 2, text: 'second', big: 999999999999999999n, flag: false, data: null })
  const rows = select<{
    id: number
    text: string
    big: bigint
    flag: boolean
    data: Uint8Array | null
  }>(db, 'Row', '1 = 1 ORDER BY big')
  db.close()
  eq(
    'select orders a BIGINT column by its number',
    rows.map((r) => r.id),
    [2, 1],
  )
  const first = rows[1]
  check('select keeps a leading BOM and a NUL', first?.text === text, JSON.stringify(first?.text))
  check(
    'select answers a BIGINT as a bigint and a BOOLEAN as a boolean',
    first?.big === 1000000000000000000n && first.flag && rows[0]?.flag === false,
  )
  check(
    'an empty BLOB reads back empty, not null',
    first?.data instanceof Uint8Array && first.data.length === 0,
  )
  eq('select keeps the schema column order', Object.keys(first ?? {}), [
    'id',
    'text',
    'big',
    'flag',
    'data',
  ])
}

// A schema's links read however SQLite takes them written: a constraint's name
// bare, in brackets or in backticks, a table and a column in another case, a
// link that names no column. A row of defaults alone is written, and a row that leaves out the
// column its nested rows are linked by is refused before any row is written.
function linksAsWritten(): void {
  const db = open(':memory:')
  db.exec(
    `CREATE TABLE "Team" ("id" TEXT PRIMARY KEY, "label" TEXT NOT NULL DEFAULT 'new');
     CREATE TABLE "Member" ("id" TEXT PRIMARY KEY, "teamId" TEXT NOT NULL,
       CONSTRAINT members FOREIGN KEY (teamid) REFERENCES "team" ("ID"));
     CREATE TABLE "Note" ("id" TEXT PRIMARY KEY, "teamId" TEXT NOT NULL,
       CONSTRAINT [notes] FOREIGN KEY ("teamId") REFERENCES "Team");
     CREATE TABLE "Tag" ("id" TEXT PRIMARY KEY, "teamId" TEXT NOT NULL,
       CONSTRAINT tag$café FOREIGN KEY ("teamId") REFERENCES "Team");
     CREATE TABLE "Pin" ("id" TEXT PRIMARY KEY, "teamId" TEXT NOT NULL,
       CONSTRAINT \`pin\`\`s\` FOREIGN KEY (\`teamId\`) REFERENCES "Team");
     CREATE TABLE "Tally" ("id" INTEGER PRIMARY KEY, "count" INTEGER NOT NULL DEFAULT 0);
     CREATE TABLE "Mark" ("id" TEXT PRIMARY KEY, "tallyId" INTEGER NOT NULL,
       CONSTRAINT "marks" FOREIGN KEY ("tallyId") REFERENCES "Tally" ("id"))`,
  )
  eq(
    'a link is read by the names its tables declare, however it is written',
    tablesOf(db)
      .flatMap((table) => table.links)
      .map((link) => [link.name, link.from, link.table, link.to]),
    [
      ['members', ['teamId'], 'Team', ['id']],
      ['notes', ['teamId'], 'Team', ['id']],
      ['tag$café', ['teamId'], 'Team', ['id']],
      ['pin`s', ['teamId'], 'Team', ['id']],
      ['marks', ['tallyId'], 'Tally', ['id']],
    ],
  )
  const opts = { tenant: 'default', tenantKind: 'none' as const }
  seedFixture(
    db,
    { teams: [{ id: 't1', members: [{ id: 'm1' }], notes: [{ id: 'n1' }] }], tallies: [{}] },
    opts,
  )
  eq(
    'and a nested row takes its link from the row it is under',
    all(db, 'SELECT "teamId" FROM "Member" UNION ALL SELECT "teamId" FROM "Note"'),
    [{ teamId: 't1' }, { teamId: 't1' }],
  )
  eq('a row of defaults alone is written', all(db, 'SELECT * FROM "Tally"'), [{ id: 1, count: 0 }])
  let refused = ''
  try {
    seedFixture(db, { teams: [{ id: 't2' }], tallies: [{ marks: [{ id: 'k1' }] }] }, opts)
  } catch (err: unknown) {
    refused = err instanceof SeedError ? err.message : String(err)
  }
  eq(
    'a row that leaves out what its nested rows are linked by is refused',
    refused,
    'Tally row must state id to hold marks',
  )
  eq('and none of that fixture was written', all(db, 'SELECT "id" FROM "Team"'), [{ id: 't1' }])
  db.close()
}

async function main(): Promise<void> {
  const sim = await launch()
  try {
    process.stdout.write('\n1. announce + reachable\n')
    check(
      'endpoint is an origin with no path',
      /^http:\/\/127\.0\.0\.1:\d+$/.test(sim.endpoint),
      sim.endpoint,
    )

    process.stdout.write('\n2. health\n')
    const health = await call(sim, '/_world/health')
    check('GET /_world/health is 200', health.status === 200, JSON.stringify(health.json))

    process.stdout.write('\n3. run isolation\n')
    const ra = await call(sim, '/reset', { method: 'POST', body: { run: 'a' } })
    const rb = await call(sim, '/reset', { method: 'POST', body: { run: 'b' } })
    check('reset a is 200', ra.status === 200, JSON.stringify(ra.json))
    check('reset b is 200', rb.status === 200, JSON.stringify(rb.json))
    const wrote = await call(sim, '/boards/brd_1/cards', {
      method: 'POST',
      run: 'a',
      body: { title: 'written-into-a' },
    })
    check('write into run a is 201', wrote.status === 201, JSON.stringify(wrote.json))
    const inA = await call(sim, '/boards/brd_1/cards', { run: 'a' })
    const inB = await call(sim, '/boards/brd_1/cards', { run: 'b' })
    eq('run a sees the write', titles(inA.json) as unknown as JsonValue, [
      'zebra',
      'apple',
      'mango',
      'written-into-a',
    ])
    eq('run b does NOT see it', titles(inB.json) as unknown as JsonValue, [
      'zebra',
      'apple',
      'mango',
    ])

    process.stdout.write('\n4. two tenants, one run, same fixture ids\n')
    const rc = await call(sim, '/reset', {
      method: 'POST',
      body: { run: 'c', tenants: ['s1', 's2'] },
    })
    check('reset with two tenants is 200', rc.status === 200, JSON.stringify(rc.json))
    const s1 = await call(sim, '/cards/crd_a', { run: 'c', tenant: 's1' })
    const s2 = await call(sim, '/cards/crd_a', { run: 'c', tenant: 's2' })
    check('tenant s1 has crd_a', s1.status === 200, JSON.stringify(s1.json))
    check('tenant s2 has the SAME id crd_a', s2.status === 200, JSON.stringify(s2.json))
    const w1 = await call(sim, '/boards/brd_1/cards', {
      method: 'POST',
      run: 'c',
      tenant: 's1',
      body: { title: 'only-in-s1' },
    })
    check('write into tenant s1 is 201', w1.status === 201, JSON.stringify(w1.json))
    eq(
      'tenant s2 is unaffected',
      titles(
        (await call(sim, '/boards/brd_1/cards', { run: 'c', tenant: 's2' })).json,
      ) as unknown as JsonValue,
      ['zebra', 'apple', 'mango'],
    )

    process.stdout.write('\n5. generic seeder, zero per-entity code\n')
    eq('seeded row counts for s1', rowsOf(rc.json, 's1'), { Board: 2, Card: 3, Owner: 1 })
    eq('seeded row counts for s2', rowsOf(rc.json, 's2'), { Board: 2, Card: 3, Owner: 1 })
    const boards = await call(sim, '/boards', { run: 'c', tenant: 's2' })
    eq(
      'nested single-object child (owner) landed',
      ((boards.json as { boards: { owner: JsonValue }[] }).boards[0] as { owner: JsonValue }).owner,
      { id: 'own_1', name: 'Ada Lovelace' },
    )

    process.stdout.write('\n6. fixture order (the unordered read trap)\n')
    const fresh = titles((await call(sim, '/boards/brd_1/cards-naive', { run: 'b' })).json)
    process.stdout.write(`       fresh seed, read with NO ORDER BY  -> ${JSON.stringify(fresh)}\n`)
    const retitled = await call(sim, '/cards/crd_a', {
      method: 'PUT',
      run: 'b',
      body: { title: 'apricot' },
    })
    check(
      'retitle (delete + re-create) is 200',
      retitled.status === 200,
      JSON.stringify(retitled.json),
    )
    const naiveTitles = titles((await call(sim, '/boards/brd_1/cards-naive', { run: 'b' })).json)
    const seqTitles = titles((await call(sim, '/boards/brd_1/cards', { run: 'b' })).json)
    process.stdout.write(
      `       after write, read with NO ORDER BY -> ${JSON.stringify(naiveTitles)}\n`,
    )
    process.stdout.write(
      `       after write, read ORDER BY seq     -> ${JSON.stringify(seqTitles)}\n`,
    )
    check(
      'the unordered read LOST fixture order (trap reproduced)',
      JSON.stringify(naiveTitles) !== JSON.stringify(['zebra', 'apricot', 'mango']),
      JSON.stringify(naiveTitles),
    )
    eq('ORDER BY seq still reads back fixture order', seqTitles as unknown as JsonValue, [
      'zebra',
      'apricot',
      'mango',
    ])

    process.stdout.write('\n7. mint + clock determinism across reset\n')
    const epoch = '2026-01-01T00:00:00Z'
    await call(sim, '/reset', { method: 'POST', body: { run: 'd', epoch } })
    const first1 = await call(sim, '/boards/brd_1/cards', {
      method: 'POST',
      run: 'd',
      body: { title: 'one' },
    })
    const first2 = await call(sim, '/boards/brd_1/cards', {
      method: 'POST',
      run: 'd',
      body: { title: 'two' },
    })
    await call(sim, '/reset', { method: 'POST', body: { run: 'd', epoch } })
    const again1 = await call(sim, '/boards/brd_1/cards', {
      method: 'POST',
      run: 'd',
      body: { title: 'one' },
    })
    const again2 = await call(sim, '/boards/brd_1/cards', {
      method: 'POST',
      run: 'd',
      body: { title: 'two' },
    })
    eq('first mint + clock', first1.json, {
      id: 'crd_new_1',
      title: 'one',
      seq: 3,
      createdAt: '2026-01-01T00:00:01.000Z',
    })
    eq('second mint + clock', first2.json, {
      id: 'crd_new_2',
      title: 'two',
      seq: 4,
      createdAt: '2026-01-01T00:00:02.000Z',
    })
    eq('same after reset (1)', again1.json, first1.json)
    eq('same after reset (2)', again2.json, first2.json)

    process.stdout.write('\n8. unrouted\n')
    const miss = await call(sim, '/no/such/thing')
    check('unrouted path is 404', miss.status === 404, JSON.stringify(miss.json))
    await new Promise((r) => setTimeout(r, 100))
    const want = unroutedLine('selftest', 'GET', '/no/such/thing')
    check('unrouted printed the stderr line', sim.stderr().includes(want), want)

    process.stdout.write('\n9. write serialization (per-run queue)\n')
    await call(sim, '/reset', { method: 'POST', body: { run: 'e' } })
    const burst = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        call(sim, '/boards/brd_2/cards', {
          method: 'POST',
          run: 'e',
          body: { title: `burst-${String(n)}` },
        }),
      ),
    )
    const seqs = burst.map((b) => (b.json as { seq: number }).seq).sort((a, b) => a - b)
    process.stdout.write(`       five concurrent POSTs -> seq ${JSON.stringify(seqs)}\n`)
    eq('concurrent writes got distinct seqs', seqs as unknown as JsonValue, [0, 1, 2, 3, 4])
    const ids = burst.map((b) => (b.json as { id: string }).id).sort()
    eq('and distinct minted ids', ids as unknown as JsonValue, [
      'crd_new_1',
      'crd_new_2',
      'crd_new_3',
      'crd_new_4',
      'crd_new_5',
    ])

    // A read must WAIT for a pending write on the same run. two-phase writes
    // its row as `phase-1`, sleeps, then updates it to `phase-2`, so a read
    // landing in the gap is NAMED stale rather than merely early. 300ms of gap
    // against a 60ms head start is not a coin flip. The read does not JOIN the
    // queue, which is what keeps this from costing writes any concurrency.
    const slow = call(sim, '/boards/brd_2/two-phase?ms=300', { method: 'POST', run: 'e' })
    await new Promise((r) => setTimeout(r, 60))
    const during = await call(sim, '/boards/brd_2/cards', { run: 'e' })
    await slow
    const seen = (during.json as { cards: { title: string }[] }).cards.map((c) => c.title)
    check(
      'a read issued mid-write never observes phase-1',
      !seen.includes('phase-1'),
      JSON.stringify(seen),
    )
    check('and it does observe the completed phase-2', seen.includes('phase-2'))

    process.stdout.write('\n10. an IPv6 bind announces a parseable authority\n')
    const v6 = await launch({ SIMWORLD_BIND_HOST: '::1' })
    try {
      check('IPv6 literal is bracketed', v6.endpoint.startsWith('http://[::1]:'), v6.endpoint)
      let parsed = ''
      try {
        parsed = new URL(v6.endpoint).href
      } catch {
        parsed = ''
      }
      check('and new URL() accepts it', parsed !== '', parsed === '' ? 'rejected' : parsed)
      const reachable = await call(v6, '/boards')
      check('and the announced authority is dialable', reachable.status === 200)
    } finally {
      v6.child.kill()
    }

    process.stdout.write('\n11. /reset refuses what it cannot interpret\n')
    const badField = await call(sim, '/reset', {
      method: 'POST',
      body: { run: 'f', workspace: 'ws_1' },
    })
    check('unknown /reset field is 400', badField.status === 400, JSON.stringify(badField.json))
    const badFixture = await call(sim, '/reset', {
      method: 'POST',
      body: { run: 'f', fixture: '../trello/v1' },
    })
    check('pathed fixture name is 400', badFixture.status === 400, JSON.stringify(badFixture.json))
    const missing = await call(sim, '/reset', {
      method: 'POST',
      body: { run: 'f', fixture: 'nope' },
    })
    check('unknown fixture name is 400', missing.status === 400, JSON.stringify(missing.json))

    // The reason two hosts may share one server. A reset used to recreate the
    // whole run FILE, so the second host's /reset destroyed the first host's
    // world; both hosts land on run `default` because no adapter sends one, so
    // this was not a corner case, it was the normal path.
    process.stdout.write('\n12. a scoped reset touches only the tenants it names\n')
    const two = await call(sim, '/reset', {
      method: 'POST',
      body: { run: 'g', tenants: ['h1', 'h2'], epoch },
    })
    eq('reset reports it was scoped', (two.json as { scoped: JsonValue }).scoped, true)
    const kept = await call(sim, '/boards/brd_1/cards', {
      method: 'POST',
      run: 'g',
      tenant: 'h1',
      body: { title: 'host-1-work' },
    })
    eq('h1 wrote and minted the first id', (kept.json as { id: JsonValue }).id, 'crd_new_1')

    const solo = await call(sim, '/reset', {
      method: 'POST',
      body: { run: 'g', tenants: ['h2'], epoch },
    })
    eq('resetting h2 alone is 200', solo.status as unknown as JsonValue, 200)
    eq(
      'and it reseeded ONLY h2',
      (solo.json as { seeded: { tenant: string }[] }).seeded.map((x) => x.tenant),
      ['h2'],
    )
    eq(
      "h1's row SURVIVED h2's reset",
      titles((await call(sim, '/boards/brd_1/cards', { run: 'g', tenant: 'h1' })).json),
      ['zebra', 'apple', 'mango', 'host-1-work'],
    )
    eq(
      'h2 is back at the fixture',
      titles((await call(sim, '/boards/brd_1/cards', { run: 'g', tenant: 'h2' })).json),
      ['zebra', 'apple', 'mango'],
    )

    // The half that a row check cannot see. The minter and the clock were
    // per-RUN, so h2's reset cleared the counter h1 was still minting from and
    // h1's next id repeated crd_new_1 -- a duplicate id inside one tenant, from
    // a reset that never named it.
    const after = await call(sim, '/boards/brd_1/cards', {
      method: 'POST',
      run: 'g',
      tenant: 'h1',
      body: { title: 'host-1-again' },
    })
    eq(
      "h1's minter was NOT rewound by h2's reset",
      (after.json as { id: JsonValue }).id,
      'crd_new_2',
    )
    const fresh2 = await call(sim, '/boards/brd_1/cards', {
      method: 'POST',
      run: 'g',
      tenant: 'h2',
      body: { title: 'host-2-first' },
    })
    eq("h2's own minter DID restart, at its own epoch", fresh2.json, {
      id: 'crd_new_1',
      title: 'host-2-first',
      seq: 3,
      createdAt: '2026-01-01T00:00:01.000Z',
    })

    // The guard that keeps the scoped delete as exhaustive as recreating the
    // file was: a table with no tenant column cannot be cleared per tenant, so
    // the reset refuses rather than leaving rows behind for the next seed.
    process.stdout.write('\n13. a schema a scoped reset cannot honor is refused\n')
    const shared = open(':memory:')
    shared.exec('CREATE TABLE "Scoped" ("tenant" TEXT); CREATE TABLE "Global" ("id" TEXT)')
    eq('untenanted() names the offending table', untenanted(tablesOf(shared)), ['Global'])
    let refused = ''
    try {
      clearTenants(shared, ['h1'])
    } catch (err: unknown) {
      refused = (err as Error).message
    }
    shared.close()
    check(
      'and clearTenants refuses that schema by name',
      refused.includes('Global') && refused.includes('tenant'),
      refused === '' ? 'did NOT throw' : refused,
    )

    // One binary, several scenarios. github is served three ways from one
    // server (three repos, one repo and no creation, and empty for the events
    // battery), which only works if a bare reset replays what the process was
    // started on rather than defaulting back to v1.
    process.stdout.write(
      '\n14. --fixture picks the startup scenario, and a bare reset replays it\n',
    )
    const alt = await launch({}, ['--fixture', 'alt'])
    try {
      const seeded = await call(alt, '/boards')
      eq(
        'startup seeded the named fixture',
        (seeded.json as { boards: { name: JsonValue }[] }).boards.map((b) => b.name),
        ['Alternate'],
      )
      const bare = await call(alt, '/reset', { method: 'POST', body: {} })
      eq('bare reset succeeds', (bare.json as { ok: JsonValue }).ok, true)
      const again = await call(alt, '/boards')
      eq(
        'and it replayed alt, NOT the default v1',
        (again.json as { boards: { name: JsonValue }[] }).boards.map((b) => b.name),
        ['Alternate'],
      )
      // A refused reset must not change what a later bare one replays. Recording
      // the name before applying it wedged the sim: the 400 left the bad name
      // remembered, so the next bare reset failed on a request already refused.
      const refusedFixture = await call(alt, '/reset', {
        method: 'POST',
        body: { fixture: 'nope' },
      })
      check(
        'a reset naming an unknown fixture is still 400',
        refusedFixture.status === 400,
        JSON.stringify(refusedFixture.json),
      )
      const after = await call(alt, '/reset', { method: 'POST', body: {} })
      eq(
        'and the refusal did NOT poison the remembered fixture',
        (after.json as { ok: JsonValue }).ok,
        true,
      )
      const kept2 = await call(alt, '/boards')
      eq(
        'so a bare reset still replays alt',
        (kept2.json as { boards: { name: JsonValue }[] }).boards.map((b) => b.name),
        ['Alternate'],
      )
    } finally {
      alt.child.kill('SIGTERM')
    }

    // A flag the engine does not implement must stop the process, not be skipped.
    // Every sim here parses argv by scanning for its own flags, so an ignored
    // one meant a caller asked for one world and silently got the default: the
    // github sim replaced one that took --repo/--metadata/--commits, and a
    // launch line carrying those announced a healthy server seeded with v1.
    process.stdout.write('\n15. an argument the engine does not implement is refused\n')
    let refusedArgv = ''
    try {
      const bad = await launch({}, ['--repo', 'integ/x=dir', '--no-create-repos'])
      bad.child.kill('SIGTERM')
    } catch (err: unknown) {
      refusedArgv = (err as Error).message
    }
    check(
      'an unknown flag fails the launch',
      refusedArgv.includes('--repo') && refusedArgv.includes('--no-create-repos'),
      refusedArgv === '' ? 'launched ANYWAY' : (refusedArgv.split('\n')[0] ?? ''),
    )
    check(
      'and it names the flags the engine does take',
      refusedArgv.includes('--fixture') && refusedArgv.includes('--port'),
      refusedArgv.split('\n')[0] ?? '',
    )
    // The likelier slip than an unknown flag: `--port N alt` is `--fixture alt`
    // with the flag dropped, and skipping the bare word served the DEFAULT
    // fixture under a line that reads as asking for another one.
    let refusedWord = ''
    try {
      const stray = await launch({}, ['alt'])
      stray.child.kill('SIGTERM')
    } catch (err: unknown) {
      refusedWord = (err as Error).message
    }
    check(
      'a stray positional fails the launch too',
      refusedWord.includes('exited 1'),
      refusedWord === '' ? 'launched ANYWAY' : (refusedWord.split('\n')[0] ?? ''),
    )

    process.stdout.write('\n16. a tenant nobody seeded is refused, not crashed\n')
    // The failure this covers reached the caller as a 500 carrying whatever
    // the sim's own query threw, which reads as a crashed service: a
    // container healthcheck that probes with a credential marked the sim
    // permanently unhealthy. Both routes to an unseeded tenant are checked,
    // because they were two separate 500s with one cause.
    const ghost = await call(sim, '/boards', { run: 'p', tenant: 'never-seeded' })
    check('an unseeded tenant is 401, not 500', ghost.status === 401, JSON.stringify(ghost.json))
    check(
      'and the refusal names the tenant it did not find',
      JSON.stringify(ghost.json).includes('never-seeded'),
      JSON.stringify(ghost.json),
    )
    // Reading a tenant must not bring it into being. `of()` mints per-tenant
    // state for any legal name on first sight, so a check written against that
    // map would answer 401 once and then serve an empty world forever after.
    const again = await call(sim, '/boards', { run: 'p', tenant: 'never-seeded' })
    check('and asking twice is still 401', again.status === 401, JSON.stringify(again.json))
    const born = await call(sim, '/reset', {
      method: 'POST',
      body: { run: 'p', tenants: ['never-seeded'] },
    })
    check('seeding it is 200', born.status === 200, JSON.stringify(born.json))
    check(
      'and now the same request is served',
      (await call(sim, '/boards', { run: 'p', tenant: 'never-seeded' })).status === 200,
      JSON.stringify((await call(sim, '/boards', { run: 'p', tenant: 'never-seeded' })).json),
    )
    // A run is its own file, so seeding a tenant in one run says nothing about
    // the same name in another.
    const elsewhere = await call(sim, '/boards', { run: 'q', tenant: 'never-seeded' })
    check(
      'the same name in another run is still unseeded',
      elsewhere.status === 401,
      JSON.stringify(elsewhere.json),
    )

    process.stdout.write('\n17. a run can be addressed by URL, not just by header\n')
    // The header and the query parameter are only reachable by a caller that
    // builds its own requests. Every mount here hands a base URL to a vendor
    // SDK and never sees the request again, which is why the run axis went
    // unused and the tenant column was made to carry host isolation instead.
    // A path prefix is just part of the base URL, so it survives the trip.
    const seedU = await call(sim, '/reset', {
      method: 'POST',
      runInPath: 'u1',
      body: { tenants: ['shared'] },
    })
    check(
      'a reset under /_run/<id> resets THAT run',
      (seedU.json as { run: string }).run === 'u1',
      JSON.stringify(seedU.json),
    )
    await call(sim, '/reset', { method: 'POST', runInPath: 'u2', body: { tenants: ['shared'] } })
    // The same tenant name in both, which is the point: notion's battery
    // shares one fixed token, so the run is the axis that separates two hosts.
    const wroteU1 = await call(sim, '/boards/brd_1/cards', {
      method: 'POST',
      runInPath: 'u1',
      tenant: 'shared',
      body: { title: 'only-in-u1' },
    })
    check('a write into run u1 is 201', wroteU1.status === 201, JSON.stringify(wroteU1.json))
    check(
      'u1 sees it',
      titles(
        (await call(sim, '/boards/brd_1/cards', { runInPath: 'u1', tenant: 'shared' })).json,
      ).includes('only-in-u1'),
      JSON.stringify(
        titles(
          (await call(sim, '/boards/brd_1/cards', { runInPath: 'u1', tenant: 'shared' })).json,
        ),
      ),
    )
    check(
      'and u2 does NOT, under the very same tenant name',
      !titles(
        (await call(sim, '/boards/brd_1/cards', { runInPath: 'u2', tenant: 'shared' })).json,
      ).includes('only-in-u1'),
      JSON.stringify(
        titles(
          (await call(sim, '/boards/brd_1/cards', { runInPath: 'u2', tenant: 'shared' })).json,
        ),
      ),
    )
    const noPrefix = await call(sim, '/boards')
    check(
      'an unprefixed URL still means the default run',
      noPrefix.status === 200,
      JSON.stringify(noPrefix.json),
    )
    const badRun = await call(sim, '/boards', { runInPath: 'bad%2Fname' })
    check(
      'an illegal run in the path is 400, not 500',
      badRun.status === 400,
      JSON.stringify(badRun.json),
    )
    // decodeURIComponent throws a URIError on this, which is not a TenantError
    // and so reached the 500 envelope: a typed URL reported as a sim bug.
    // The engine keeps internal files under names a run cannot spell, and the
    // seeded templates now live in their own directory as well. Both rest on
    // checkName refusing a leading underscore, so that refusal is pinned here:
    // loosening the name rule would otherwise let a reset overwrite a cached
    // template and hand later runs the wrong database.
    for (const reserved of ['_seeded-0', '_build-0', '_template']) {
      const viaPath = await call(sim, '/boards', { runInPath: reserved })
      check(
        `a run named ${reserved} is refused in the path`,
        viaPath.status === 400,
        JSON.stringify(viaPath.json),
      )
      const viaBody = await call(sim, '/reset', { method: 'POST', body: { run: reserved } })
      check(`and refused in the /reset body`, viaBody.status === 400, JSON.stringify(viaBody.json))
    }
    const badEscape = await call(sim, '/boards', { runInPath: '%ZZ' })
    check(
      'a malformed percent escape in the run is 400, not 500',
      badEscape.status === 400,
      JSON.stringify(badEscape.json),
    )
    // The prefix fills in an ABSENT run only. Overwriting a malformed one
    // turned a request that owes a 400 into a successful reset.
    for (const bad of [12, '']) {
      const malformed = await call(sim, '/reset', {
        method: 'POST',
        runInPath: 'u1',
        body: { run: bad, tenants: ['shared'] },
      })
      check(
        `a malformed body run ${JSON.stringify(bad)} is still refused`,
        malformed.status === 400,
        JSON.stringify(malformed.json),
      )
    }
    // The router matched on the stripped path, but a handler reads ctx.url
    // directly. github renders that pathname into a response body and the http
    // sim looks rows up by it, so a prefix left on it is a wrong answer, not
    // just untidy output; it also put the harness's random run id into error
    // text, which a golden cannot match twice.
    const here = await call(sim, '/whereami?x=1', { runInPath: 'u1', tenant: 'shared' })
    check(
      'a handler sees the path WITHOUT the run prefix',
      (here.json as { path: string }).path === '/whereami',
      JSON.stringify(here.json),
    )
    check(
      'but a URL it mints to be followed BACK keeps the prefix',
      (here.json as { self: string }).self === '/_run/u1/whereami',
      JSON.stringify(here.json),
    )
    const bare = await call(sim, '/whereami?x=1')
    check(
      'and carries no prefix when the request arrived without one',
      (bare.json as { self: string }).self === '/whereami',
      JSON.stringify(bare.json),
    )
    check(
      'while still being told which run it is in, with the query intact',
      (here.json as { run: string }).run === 'u1' &&
        (here.json as { query: string }).query === '?x=1',
      JSON.stringify(here.json),
    )
    const clash = await call(sim, '/reset', {
      method: 'POST',
      runInPath: 'u1',
      body: { run: 'u2', tenants: ['shared'] },
    })
    check(
      'a body naming a different run than the prefix is refused',
      clash.status === 400,
      JSON.stringify(clash.json),
    )

    process.stdout.write('\n18. a run copied from the seeded template is complete\n')
    // A new run is served by copying a template that was itself seeded once,
    // rather than by seeding again. The hazard is SQLite's -wal: only the last
    // connection to close folds it back into the .db, so snapshotting a LIVE
    // run file captures a database missing its most recent commits. The
    // template is therefore built in a throwaway run that is disconnected
    // first, and this is what proves that worked: a copied run must be
    // indistinguishable from one that ran the seed itself.
    const copied = await call(sim, '/boards/brd_1/cards', { runInPath: 'w1', tenant: 'x' })
    check('a run never reset yet is not served', copied.status === 401, JSON.stringify(copied.json))
    await call(sim, '/reset', { method: 'POST', runInPath: 'w1', body: { tenants: ['x'] } })
    const fromTemplate = await call(sim, '/boards/brd_1/cards', { runInPath: 'w1', tenant: 'x' })
    const fromSeed = await call(sim, '/boards/brd_1/cards')
    check(
      'and once seeded it matches a run that seeded itself, exactly',
      JSON.stringify(fromTemplate.json) === JSON.stringify(fromSeed.json),
      `${JSON.stringify(fromTemplate.json)} vs ${JSON.stringify(fromSeed.json)}`,
    )
    // The row report has to survive too: a run served from a copy never ran
    // the seed that counts them, so /reset would answer an empty report.
    const report = await call(sim, '/reset', {
      method: 'POST',
      runInPath: 'w2',
      body: { tenants: ['x'] },
    })
    check(
      'and /reset still reports the rows it would have seeded',
      Object.keys(rowsOf(report.json, 'x') as Record<string, JsonValue>).length > 0,
      JSON.stringify(rowsOf(report.json, 'x')),
    )

    // The epoch is an input to the seed, so it is part of the template key.
    // Without it the SECOND epoch is served the FIRST one's rows: the template
    // is cached under (fixture, tenants, extras) and a seed that stamped a
    // timestamp stamped the first caller's clock into every later run.
    const stampOf = async (run: string, epoch: string): Promise<string> => {
      await call(sim, '/reset', {
        method: 'POST',
        runInPath: run,
        body: { tenants: ['stamped'], epoch },
      })
      const cards = await call(sim, '/boards/brd_1/cards', { runInPath: run, tenant: 'stamped' })
      const body = cards.json as Record<string, JsonValue> | null
      const rows = Array.isArray(body?.cards) ? body.cards : []
      const found = rows.find((r) => (r as Record<string, JsonValue>).id === 'crd_epoch')
      return String((found as Record<string, JsonValue> | undefined)?.title ?? 'missing')
    }
    const stampA = await stampOf('ep1', '2026-01-01T00:00:00Z')
    const stampB = await stampOf('ep2', '2031-07-04T00:00:00Z')
    const stampC = await stampOf('ep3', '2026-01-01T00:00:00Z')
    check('a seed reads the reset epoch', stampA === '2026-01-01T00:00:00Z', stampA)
    check(
      'a second epoch does not reuse the first template',
      stampB === '2031-07-04T00:00:00Z',
      stampB,
    )
    check('and the same epoch does reuse it', stampC === stampA, `${stampC} vs ${stampA}`)

    process.stdout.write('\n19. a seed that fails leaves nothing behind\n')
    const boom = await call(sim, '/reset', {
      method: 'POST',
      runInPath: 'v1',
      body: { tenants: ['boom'] },
    })
    check('a reset whose afterRows throws is 500', boom.status === 500, JSON.stringify(boom.json))
    // The tenant must NOT count as seeded: it was marked at the START of the
    // reset once, which served a half-built world as a valid one.
    const afterBoom = await call(sim, '/boards', { runInPath: 'v1', tenant: 'boom' })
    check(
      'and the tenant it failed on is not served',
      afterBoom.status === 401,
      JSON.stringify(afterBoom.json),
    )
    // And the pool must not be wedged. The failed build's promise is evicted
    // so this retries the seed rather than replaying the rejection, which is
    // exactly why its throwaway client and files have to be cleaned up too.
    const recover = await call(sim, '/reset', {
      method: 'POST',
      runInPath: 'v2',
      body: { tenants: ['fine'] },
    })
    check('a later reset still works', recover.status === 200, JSON.stringify(recover.json))
    check(
      'and serves its data',
      (await call(sim, '/boards', { runInPath: 'v2', tenant: 'fine' })).status === 200,
      JSON.stringify((await call(sim, '/boards', { runInPath: 'v2', tenant: 'fine' })).json),
    )
    // Retried twice, because the first failure is the one that evicts and the
    // second is the one that would replay a remembered rejection.
    const boomAgain = await call(sim, '/reset', {
      method: 'POST',
      runInPath: 'v3',
      body: { tenants: ['boom'] },
    })
    check(
      'a repeat of the failing reset still reaches the seed',
      boomAgain.status === 500,
      JSON.stringify(boomAgain.json),
    )

    process.stdout.write('\n20. a request cannot preempt a run being installed\n')
    // The sim that opts OUT of the unknown-tenant refusal is the one at risk,
    // because nothing holds its requests while a reset runs. Building a ctx
    // calls pool.client(run), which CREATES the run from the schema-only
    // template; the reset then found that client already there and never
    // copied its seeded one, so the run stayed empty and the reset still
    // answered 200. Probed on github before the fix: 0 rows where 357 were
    // expected.
    const lazy = await launch({ SELFTEST_LAZY_TENANTS: '1' })
    try {
      const resetting = call(lazy, '/reset', {
        method: 'POST',
        runInPath: 'z1',
        body: { tenants: ['slow'] },
      })
      // Into the middle of the seed, which tenant `slow` holds open for 300ms.
      await new Promise((ok) => setTimeout(ok, 100))
      // /_world/health describes the caller's own worlds, so the throwaway the
      // template is built in must never appear among them. It used to, for the
      // length of the seed, because it was registered in the same client map
      // runs() reads.
      const mid = await call(lazy, '/_world/health')
      check(
        'health counts no internal build while one is running',
        (mid.json as { runs: number }).runs === 1,
        JSON.stringify(mid.json),
      )
      const raced = await call(lazy, '/boards', { runInPath: 'z1', tenant: 'slow' })
      const done = await resetting
      check('the reset succeeds', done.status === 200, JSON.stringify(done.json))
      check(
        'the raced request waited for it rather than creating an empty run',
        raced.status === 200 && (raced.json as { boards: unknown[] }).boards.length === 2,
        JSON.stringify(raced.json),
      )
      check(
        'and the run really holds its data afterwards',
        titles((await call(lazy, '/boards/brd_1/cards', { runInPath: 'z1', tenant: 'slow' })).json)
          .length === 3,
        JSON.stringify(
          titles(
            (await call(lazy, '/boards/brd_1/cards', { runInPath: 'z1', tenant: 'slow' })).json,
          ),
        ),
      )
      // Opting out is still opting out: an unseeded tenant is served, not
      // refused, which is what dropbox needs and what a blanket refusal broke.
      const lazyMiss = await call(lazy, '/boards', { runInPath: 'z2', tenant: 'never' })
      check(
        'a sim that declares no unknownTenant still serves an unseeded tenant',
        lazyMiss.status === 200,
        JSON.stringify(lazyMiss.json),
      )
    } finally {
      lazy.child.kill('SIGTERM')
    }

    // 20. The fixture root is a LAUNCH argument, and moving it moves the whole
    // tree the sim reads: a harness pointing a sim at its own fixtures used
    // to bind-mount files into the checkout one at a time, and then whole
    // directories once sims began seeding from `sourceDir`. What a REQUEST may
    // ask for is unchanged, which is the half that has to be re-proved: a
    // pathed name is still refused, now against the moved root.
    process.stdout.write('\n20. --fixture-root moves the tree without opening the name\n')
    const rootDir = mkdtempSync(join(tmpdir(), 'simworld-fixture-root-'))
    writeFixture('selftest', 'v1', rootDir, {
      boards: [
        { id: 'brd_root', name: 'Rooted', cards: [{ id: 'crd_root', title: 'from-the-root' }] },
      ],
    })
    // A child table as a file of its own: each row names its parent by the
    // parent's id column, and takes its place from the line it is on.
    writeFixture('selftest', 'flat', rootDir, {
      boards: [{ id: 'brd_flat', name: 'Flat' }],
      cards: [
        { id: 'crd_b', boardId: 'brd_flat', title: 'second', seq: 1 },
        { id: 'crd_a', boardId: 'brd_flat', title: 'first', seq: 0 },
      ],
    })
    const pinned = writeFixture('selftest', 'pinned', rootDir, {
      boards: [{ id: 'brd_pin', name: 'Pinned' }],
    })
    const rooted = await launch({}, ['--fixture-root', rootDir])
    try {
      const seeded = await call(rooted, '/reset', { method: 'POST', body: { fixture: 'v1' } })
      check('a reset under a moved root is 200', seeded.status === 200, JSON.stringify(seeded.json))
      eq(
        'and it seeded the fixture from THERE, not from the checkout',
        titles((await call(rooted, '/boards/brd_root/cards')).json),
        ['from-the-root'],
      )
      // The checkout's own v1 has brd_1 with three cards; if the root had
      // merged rather than moved, this would answer those three. The sim
      // answers an unknown board with an empty list rather than a 404, so the
      // emptiness is what says the board was never seeded.
      eq(
        'and the checkout fixture is not reachable from there',
        titles((await call(rooted, '/boards/brd_1/cards')).json),
        [],
      )
      // The hole #937 closed stays closed. `alt` exists in the CHECKOUT's
      // selftest directory and not under the moved root, so a name that walks
      // out of the moved root would find it -- and is refused before it can.
      const escape = await call(rooted, '/reset', {
        method: 'POST',
        body: { fixture: `../../${'fixtures'}/selftest/alt` },
      })
      check(
        'a pathed name is still 400 under a moved root',
        escape.status === 400,
        JSON.stringify(escape.json),
      )
      const flat = await call(rooted, '/reset', { method: 'POST', body: { fixture: 'flat' } })
      check(
        'a child table in a file of its own is 200',
        flat.status === 200,
        JSON.stringify(flat.json),
      )
      eq(
        'and its rows join the parent they name, in the order they state',
        titles((await call(rooted, '/boards/brd_flat/cards')).json),
        ['first', 'second'],
      )
      writeFileSync(join(pinned, SCHEMA_PIN), 'another-schema\n')
      const other = await call(rooted, '/reset', { method: 'POST', body: { fixture: 'pinned' } })
      check(
        'a world that pins another schema is 400',
        other.status === 400,
        JSON.stringify(other.json),
      )
      eq(
        'and the refused reset left the rows as they were',
        titles((await call(rooted, '/boards/brd_flat/cards')).json),
        ['first', 'second'],
      )
      const schema = join(HERE, 'schema.sql')
      writeFileSync(join(pinned, SCHEMA_PIN), `${schemaDigest(schema)}\n`)
      const same = await call(rooted, '/reset', { method: 'POST', body: { fixture: 'pinned' } })
      check('and one that pins this schema is 200', same.status === 200, JSON.stringify(same.json))
      const source = readFileSync(schema, 'utf8')
      const rewired = join(rootDir, 'rewired.sql')
      const board = 'CREATE TABLE "Board" ('
      writeFileSync(
        rewired,
        `-- a note\n\n${source.replace(board, `${board}\n  -- another\n`).replaceAll('  "', '    "')}`,
      )
      eq(
        'a schema keeps its digest when its comments and its spacing change',
        schemaDigest(rewired),
        schemaDigest(schema),
      )
      writeFileSync(rewired, source.replace(board, `${board}\n  "extra" TEXT,`))
      check(
        'and takes another when a table gains a column',
        schemaDigest(rewired) !== schemaDigest(schema),
        schemaDigest(rewired),
      )
      const spaced = (note: string): string => {
        writeFileSync(
          rewired,
          source.replace(board, `${board}\n  "note" TEXT NOT NULL DEFAULT '${note}',`),
        )
        return schemaDigest(rewired)
      }
      check(
        'and a quoted default that gains a space is another schema',
        spaced('needs review') !== spaced('needs  review'),
        spaced('needs  review'),
      )
      check(
        'on its second line too',
        spaced('needs\n review') !== spaced('needs\nreview'),
        spaced('needs\n review'),
      )
      writeFileSync(rewired, source.replace(board, `${board} -- beside it`))
      eq(
        'and a comment beside a statement leaves the digest as it was',
        schemaDigest(rewired),
        schemaDigest(schema),
      )
    } finally {
      rooted.child.kill('SIGTERM')
      rmSync(rootDir, { recursive: true, force: true })
    }

    // The python host rides every backend on one aiohttp pool, which reuses a
    // socket idle for up to 15s and never reads the timeout a server
    // advertises. Node closes an idle keep-alive socket one second after its
    // keepAliveTimeout, 5s by default, so a request written at that instant is
    // answered with a disconnect, and aiohttp re-sends only an idempotent
    // method: dropbox posts every read, and its grep died in CI with
    // `Server disconnected` after a run of shell-only cases left the pool
    // idle. The sim has to hold the socket past the pool's reuse window, and
    // the header is where that promise is visible.
    process.stdout.write('\n21. an idle keep-alive socket outlives the python pool reuse window\n')
    const advertised = await keepAliveHeader(sim.endpoint)
    eq(
      'the server advertises the engine keep-alive timeout',
      advertised,
      `timeout=${String(KEEP_ALIVE_TIMEOUT_MS / 1000)}`,
    )
    const AIOHTTP_KEEPALIVE_S = 15
    check(
      'and it is longer than aiohttp will reuse an idle socket',
      Number(advertised.replace('timeout=', '')) > AIOHTTP_KEEPALIVE_S,
      advertised,
    )

    process.stdout.write('\n22. afterReset fires for every reset, successful or not\n')
    // Three promises, each easy to lose: it fires on both reset branches, it
    // fires on the FAILING path too, and it is handed the run's OWN client.
    const hooked = await launch()
    try {
      const reseed = (run: string, tenant: string): ReturnType<typeof call> =>
        call(hooked, '/reset', { method: 'POST', runInPath: run, body: { tenants: [tenant] } })
      const touch = (run: string): ReturnType<typeof call> =>
        call(hooked, '/_selftest/resets', { runInPath: run, tenant: 'a1' })
      // Two runs, because "the run's OWN client" is not testable with one. A
      // run's first reset precedes any request on it, so the sim cannot have
      // learnt its name yet; the resets after a request are the ones that
      // distinguish z1's client from z2's.
      await reseed('z1', 'a1')
      await reseed('z2', 'a1')
      await touch('z1')
      await touch('z2')
      await reseed('z1', 'a1')
      await reseed('z2', 'a1')
      const failing = await reseed('z1', 'boom')
      check('the failing reset is a 500', failing.status === 500, String(failing.status))
      const seen = await touch('z1')
      const rows = Array.isArray(seen.json) ? seen.json : []
      const row = (r: JsonValue): Record<string, JsonValue> =>
        typeof r === 'object' && r !== null && !Array.isArray(r) ? r : {}
      // `default` leads because `start()` seeds that run before it listens,
      // and a startup seed IS a reset. `boom` trails because the hook fires on
      // the failing path too.
      eq(
        'it fired once per reset, in order, with the tenants each named',
        rows.map((r) => String(row(r).tenants)),
        ['default', 'a1', 'a1', 'a1', 'a1', 'boom'],
      )
      // The three resets that followed a request on their run.
      eq(
        'and each with the client of the run being reset',
        rows.slice(3).map((r) => String(row(r).run)),
        ['z1', 'z2', 'z1'],
      )
    } finally {
      hooked.child.kill('SIGTERM')
    }

    // The sims keep their own copy so they never import the product they
    // stand in front of; this pins the copy to core's helpers.
    process.stdout.write('\n23. the slash helpers match core\n')
    const samples = [
      '',
      '/',
      '//',
      '///',
      'a',
      '/a',
      'a/',
      '/a/',
      '//a//',
      'a/b/c',
      '/a/b/c/',
      'a//b',
    ]
    eq('stripSlash matches core', samples.map(stripSlash), samples.map(core.stripSlash))
    eq('rstripSlash matches core', samples.map(rstripSlash), samples.map(core.rstripSlash))

    sqlRoundTrip()
    linksAsWritten()

    process.stdout.write(`\nselftest: ${String(checks)} checks passed\n`)
  } finally {
    sim.child.kill('SIGTERM')
  }
}

await main()
await runLifecycleTests()
await runFaultTests()
await runRequestTests()
await runProfileTests()
await runClockTests()
runRangeTests()
await runRowsTests()
await runHoldTests()
await runSnapshotTests()
await runWorldTests()
