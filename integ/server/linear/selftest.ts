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

import { spawn } from 'node:child_process'
import type { ChildProcessByStdio } from 'node:child_process'
import { dirname, join } from 'node:path'
import type { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { ANNOUNCE_RE } from '../kit/typescript/announce.ts'
import type { JsonValue } from '../kit/typescript/types.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const INTEG = join(HERE, '..', '..')
// A fixture member's email, which the fake takes as its key.
const SAM = 'sam@strukto.ai'

type Obj = Record<string, JsonValue>

let checks = 0

function check(name: string, ok: boolean, detail = ''): void {
  checks += 1
  const line = `  ${ok ? 'ok  ' : 'FAIL'} ${String(checks).padStart(2, '0')} ${name}`
  process.stdout.write(detail === '' ? `${line}\n` : `${line}  [${detail}]\n`)
  if (!ok) throw new Error(`linear selftest failed: ${name} ${detail}`)
}

function eq(name: string, got: JsonValue | undefined, want: JsonValue): void {
  const a = JSON.stringify(got)
  const b = JSON.stringify(want)
  check(name, a === b, a === b ? '' : `got ${a} want ${b}`)
}

function obj(value: JsonValue | undefined): Obj {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

// A field's value, null when the object has none.
function field(o: Obj, key: string): JsonValue {
  return o[key] ?? null
}

function arr(value: JsonValue | undefined): JsonValue[] {
  return Array.isArray(value) ? value : []
}

interface Fake {
  child: ChildProcessByStdio<null, Readable, Readable>
  endpoint: string
}

async function launch(): Promise<Fake> {
  const child = spawn(
    join(INTEG, 'node_modules', '.bin', 'tsx'),
    [join(HERE, 'main.ts'), '--port', '0'],
    { cwd: INTEG, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } },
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
      bad(new Error(`fake exited ${String(code)} before announcing\n${err}`))
    })
  })
  try {
    check('the fake announces its endpoint', ANNOUNCE_RE.test(first), first)
  } catch (error) {
    child.kill()
    throw error
  }
  return { child, endpoint: first.split('=').slice(1).join('=') }
}

// One GraphQL operation, by its name, as the person whose email is `key`.
async function ask(at: string, operation: string, variables: Obj, key = SAM): Promise<Obj> {
  const response = await fetch(`${at}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: key },
    body: JSON.stringify({ query: `query ${operation}`, variables }),
  })
  return obj((await response.json()) as JsonValue)
}

function data(reply: Obj): Obj {
  return obj(reply.data)
}

function errorOf(reply: Obj): string {
  const message = obj(arr(reply.errors)[0]).message
  return typeof message === 'string' ? message : ''
}

async function comments(at: string, issueId: string): Promise<Obj[]> {
  const found = data(await ask(at, 'IssueComments', { issueId, first: 250 }))
  return arr(obj(obj(found.issue).comments).nodes).map(obj)
}

async function replies(at: string): Promise<void> {
  const top = data(
    await ask(at, 'CommentCreate', { input: { issueId: 'iss_plat_2', body: 'Who owns this?' } }),
  )
  const topId = String(obj(obj(top.commentCreate).comment).id)
  const reply = data(await ask(at, 'CommentCreate', { input: { parentId: topId, body: 'I do.' } }))
  const made = obj(obj(reply.commentCreate).comment)
  eq('a reply with no issueId lands on its parent comment issue', obj(made.issue).id, 'iss_plat_2')
  const thread = await comments(at, 'iss_plat_2')
  eq(
    'a reply names the comment it answers, and a comment that answers none names nothing',
    thread.map((c) => [field(c, 'body'), field(c, 'parent')]),
    [
      ['Who owns this?', null],
      ['I do.', { id: topId }],
    ],
  )
  const seeded = await comments(at, 'iss_plat_1')
  eq(
    'a seeded comment answers none',
    seeded.map((c) => field(c, 'parent')),
    seeded.map(() => null),
  )
  eq(
    'a reply to a comment that does not exist is refused',
    errorOf(await ask(at, 'CommentCreate', { input: { parentId: 'cmt_none', body: 'x' } })),
    'comment not found',
  )
  eq(
    "a reply that names another issue than its parent's is refused",
    errorOf(
      await ask(at, 'CommentCreate', {
        input: { issueId: 'iss_plat_1', parentId: topId, body: 'x' },
      }),
    ),
    'the parent comment is on another issue',
  )
  eq('the refused replies wrote nothing', (await comments(at, 'iss_plat_2')).length, 2)
  const read = obj(data(await ask(at, 'Comment', { id: String(made.id) })).comment)
  eq(
    'a comment read by its id carries its parent and its issue',
    [field(read, 'body'), field(read, 'parent'), field(read, 'issue')],
    ['I do.', { id: topId }, { id: 'iss_plat_2', identifier: 'PLAT-2' }],
  )
  eq(
    'a comment id that names nothing reads as null',
    data(await ask(at, 'Comment', { id: 'cmt_none' })).comment,
    null,
  )
}

async function moves(at: string, issueId: string): Promise<JsonValue[]> {
  const found = obj(data(await ask(at, 'IssueHistory', { issueId })).issue)
  return arr(obj(found.history).nodes).map((node) => {
    const move = obj(node)
    return [obj(move.fromState).name ?? null, obj(move.toState).name ?? null]
  })
}

async function history(at: string): Promise<void> {
  eq('a seeded issue has moved nowhere yet', await moves(at, 'iss_plat_1'), [])
  await ask(at, 'IssueUpdate', { id: 'iss_plat_1', input: { stateId: 'st_done' } })
  await ask(at, 'IssueUpdate', { id: 'PLAT-1', input: { stateId: 'st_todo' } })
  await ask(at, 'IssueUpdate', { id: 'iss_plat_1', input: { stateId: 'st_todo' } })
  await ask(at, 'IssueUpdate', { id: 'iss_plat_1', input: { title: 'Add the search API' } })
  eq(
    'each state change is one move, in order, and a write that keeps the state is none',
    await moves(at, 'iss_plat_1'),
    [
      ['In Progress', 'Done'],
      ['Done', 'Todo'],
    ],
  )
  const first = obj(
    arr(
      obj(obj(data(await ask(at, 'IssueHistory', { issueId: 'PLAT-1' })).issue).history).nodes,
    )[0],
  )
  eq(
    'a move carries who made it, when, and an id of its place in the history',
    [field(first, 'id'), field(first, 'createdAt'), field(obj(first.actor), 'email')],
    ['iss_plat_1-move-1', '2026-06-19T00:00:00.000Z', SAM],
  )
  const related = data(
    await ask(at, 'CreateIssueRelation', {
      input: { issueId: 'iss_plat_2', relatedIssueId: 'iss_plat_1', type: 'duplicate' },
    }),
  )
  const relationId = String(obj(obj(related.issueRelationCreate).issueRelation).id)
  await ask(at, 'DeleteIssueRelation', { id: relationId })
  eq(
    'marking an issue a duplicate moves it, and undoing that moves it back',
    await moves(at, 'iss_plat_2'),
    [
      ['Todo', 'Duplicate'],
      ['Duplicate', 'Todo'],
    ],
  )
  eq(
    'an issue id that names nothing has no history',
    data(await ask(at, 'IssueHistory', { issueId: 'iss_none' })).issue,
    null,
  )
  const kept = await ask(at, 'IssueUpdate', { id: 'iss_plat_1', input: { stateId: [] } })
  const repaired = await ask(at, 'IssueUpdate', { id: 'iss_plat_1', input: { stateId: 'st_done' } })
  await ask(at, 'IssueUpdate', { id: 'iss_plat_1', input: { stateId: null } })
  eq(
    'a state that is no id, its repair and a cleared state each move the issue',
    [errorOf(kept), errorOf(repaired), ...(await moves(at, 'iss_plat_1')).slice(2)],
    ['', '', ['Todo', null], [null, 'Done'], ['Done', null]],
  )
  await ask(at, 'IssueUpdate', { id: 'iss_plat_1', input: { stateId: 'st_prog' } })
  await ask(at, 'IssueUpdate', { id: 'iss_plat_1', input: { stateId: [] } })
  const duplicate = await ask(at, 'CreateIssueRelation', {
    input: { issueId: 'iss_plat_1', relatedIssueId: 'iss_plat_2', type: 'duplicate' },
  })
  eq(
    'an issue whose state is no id is marked a duplicate, and the move is kept',
    [errorOf(duplicate), (await moves(at, 'iss_plat_1')).at(-1) ?? null],
    ['', [null, 'Duplicate']],
  )
}

const fake = await launch()
try {
  await replies(fake.endpoint)
  await history(fake.endpoint)
  process.stdout.write(`linear selftest: ${String(checks)} checks passed\n`)
} finally {
  fake.child.kill()
}
