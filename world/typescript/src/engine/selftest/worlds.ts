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
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SeedError } from '../errors.ts'
import { SCHEMA_PIN, filesUnder } from '../fixture.ts'
import { ROWS_PATH } from '../rows.ts'
import { start } from '../serve.ts'
import type { RunSnapshot } from '../snapshot.ts'
import type { JsonValue } from '../types.ts'
import { FIXTURES, selftestSim } from './sim.ts'

function base64(text: string): string {
  return Buffer.from(text).toString('base64')
}

// What a reset carrying its world does: its tables seed the run, its files
// reach the sim by their paths inside it as a named world's do from disk,
// and a bare reset of the run loads it again.
export async function runWorldTests(): Promise<void> {
  const under = new Map([
    ['top/tree/z', Buffer.alloc(0)],
    ['top/a.txt', Buffer.alloc(0)],
    ['top/a/b', Buffer.alloc(0)],
    ['other.txt', Buffer.alloc(0)],
  ])
  assert.deepEqual(
    [...filesUnder(under, 'top').keys()],
    ['a/b', 'a.txt', 'tree/z'],
    'a folder before a name',
  )
  const slashed = filesUnder(new Map([['top/tree/z', Buffer.from('zed')]]), 'top/tree/')
  assert.deepEqual([...slashed], [['z', Buffer.from('zed')]], 'a trailing slash keeps the bytes')
  assert.throws(() => filesUnder(under, 'gone'), SeedError, 'a folder its world has not')

  const root = mkdtempSync(join(tmpdir(), 'simworld-worlds-'))
  cpSync(join(FIXTURES, 'selftest'), join(root, 'selftest'), { recursive: true })
  mkdirSync(join(root, 'corpus', 'deep'), { recursive: true })
  writeFileSync(join(root, 'corpus', 'deep', 'note.txt'), 'linked')
  symlinkSync('../../corpus', join(root, 'selftest', 'v1', 'shared'))
  writeFileSync(join(root, 'selftest', 'v1', 'readme.md'), 'beside')
  const looped = join(root, 'selftest', 'looped')
  mkdirSync(looped)
  writeFileSync(join(looped, 'boards.jsonl'), '{"id": "brd_1", "name": "Roadmap"}\n')
  writeFileSync(join(looped, 'cards.jsonl'), '{"id": "crd_9", "boardId": "brd_1", "title": "x"}\n')
  symlinkSync('.', join(looped, 'again'))
  const seen: Record<string, string>[] = []
  const started = await start(
    {
      ...selftestSim,
      afterRows: (_sql, _tenant, written) => {
        seen.push(
          Object.fromEntries([...written.files].map(([path, bytes]) => [path, bytes.toString()])),
        )
        if (written.files.has('refuse.txt')) throw new SeedError('a world holding refuse.txt')
      },
    },
    { fixtureRoot: root },
  )
  const { endpoint } = started
  const reset = (run: string, body: JsonValue): Promise<Response> =>
    fetch(`${endpoint}/_run/${run}/reset`, { method: 'POST', body: JSON.stringify(body) })
  const titles = async (run: string): Promise<string[]> => {
    const res = await fetch(`${endpoint}/_run/${run}/boards/brd_1/cards`)
    return ((await res.json()) as { cards: { title: string }[] }).cards.map((c) => c.title)
  }
  const world = (title: string, files: Record<string, string> = {}): JsonValue => ({
    tables: {
      boards: [{ id: 'brd_1', name: 'Roadmap' }],
      cards: [{ id: 'crd_1', boardId: 'brd_1', title }],
    },
    files,
  })
  try {
    seen.length = 0
    assert.equal((await reset('named', { fixture: 'v1', tenants: ['own'] })).status, 200)
    assert.deepEqual(
      seen.at(-1),
      { 'readme.md': 'beside', 'shared/deep/note.txt': 'linked' },
      "a named world's files reach the sim, a linked folder read as if it sat there",
    )

    seen.length = 0
    const carried = await reset('a', { world: world('fig', { 'docs/plan.md': base64('# plan') }) })
    assert.equal(carried.status, 200)
    assert.deepEqual(await titles('a'), ['fig'], 'a carried world seeds the run')
    assert.deepEqual(seen.at(-1), { 'docs/plan.md': '# plan' }, 'and its files reach the sim')

    assert.equal((await reset('b', { world: world('kiwi') })).status, 200)
    assert.deepEqual(await titles('b'), ['kiwi'], 'another world on a fresh run is its own')
    assert.deepEqual(await titles('a'), ['fig'])

    const rows = await fetch(`${endpoint}/_run/a${ROWS_PATH}`, {
      method: 'PUT',
      body: JSON.stringify({ cards: [{ id: 'crd_2', boardId: 'brd_1', title: 'pear' }] }),
    })
    assert.equal(rows.status, 200)
    assert.deepEqual(seen.at(-1), {}, 'a rows call hands the sim no files')
    assert.equal((await reset('a', {})).status, 200)
    assert.deepEqual(await titles('a'), ['fig'], 'a bare reset loads the run with its world again')

    const taken = (await (await fetch(`${endpoint}/_world/runs/a/snapshot`)).json()) as RunSnapshot
    assert.equal(taken.fixture, undefined, 'a snapshot of the run carries its world, not a name')
    const loaded = await fetch(`${endpoint}/_world/runs/c/load`, {
      method: 'POST',
      body: JSON.stringify(taken),
    })
    assert.equal(loaded.status, 200)
    await fetch(`${endpoint}/_run/c${ROWS_PATH}`, { method: 'PUT', body: '{"cards": []}' })
    assert.equal((await reset('c', {})).status, 200)
    assert.deepEqual(await titles('c'), ['fig'], 'a loaded run reloads the world it carried')

    const refused = async (body: JsonValue, says: string): Promise<void> => {
      const res = await reset('d', body)
      assert.equal(res.status, 400, says)
      const answer = (await res.json()) as { message: string }
      assert.ok(answer.message.includes(says), `${says}: ${answer.message}`)
    }
    await refused(
      { fixture: 'v1', world: world('x') },
      'names a fixture or carries a world, not both',
    )
    await refused({ world: world('x', { '../escape': base64('x') }) }, 'a world file path')
    await refused({ world: world('x', { 'a.bin': 'not base64!' }) }, 'must be base64')
    await refused({ world: { tables: {}, rows: [] } }, 'a world has tables and files, not rows')
    await refused({ world: world('x', { [SCHEMA_PIN]: '0'.repeat(64) }) }, 'pins another')
    await refused(
      { world: { tables: { cards: [{ id: 'crd_x', title: 'no board' }] } } },
      'leaves out boardId',
    )
    await refused(
      { world: JSON.parse('{"tables": {"__proto__": []}}') as JsonValue },
      'fixture key __proto__ names no table',
    )

    const looping = await reset('a', { fixture: 'looped' })
    assert.equal(looping.status, 400, 'a named world whose files cannot be read is refused')
    assert.deepEqual(await titles('a'), ['fig'], 'before the run loses the rows it held')
    const unseeded = await reset('a', {
      world: { tables: { boards: [{ id: 'brd_1', name: 'Roadmap' }], cards: [{ id: 'crd_x' }] } },
    })
    assert.equal(unseeded.status, 400, 'a world the seed refuses is refused')
    assert.deepEqual(await titles('a'), ['fig'], 'and the run keeps the rows it held')
    const unwanted = await reset('a', { world: world('kiwi', { 'refuse.txt': base64('no') }) })
    assert.equal(unwanted.status, 400, 'a world the sim refuses after its rows are in is refused')
    assert.deepEqual(await titles('a'), ['fig'], 'and its rows are taken back')
    const titled = await fetch(`${endpoint}/_run/a/boards/brd_1/cards`)
    assert.equal(titled.status, 200, 'and the run still serves its tenant')
    process.stdout.write('  ok   a reset carrying its world, and its files\n')
  } finally {
    await started.close()
    rmSync(root, { recursive: true, force: true })
  }
}
