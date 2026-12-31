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

import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { getNamedType, isInputObjectType } from 'graphql'
import type { GraphQLInputType } from 'graphql'
import type { JsonValue } from '../../engine/types.ts'
import { config } from './config.ts'
import { SCHEMA } from './project.ts'
import { check, eq, passed, serving, simOf } from '../../testkit.ts'
import { arr, obj } from '../../engine/json.ts'

// A fixture member's email, which the sim takes as its key.
const SAM = 'sam@strukto.ai'

type Obj = Record<string, JsonValue>

const DOCS: Readonly<Record<string, string>> = {
  IssueComments: `query IssueComments($issueId: String!, $first: Int, $after: String) {
    issue(id: $issueId) {
      comments(first: $first, after: $after) {
        nodes { id body url createdAt updatedAt user { id name displayName email } parent { id } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }`,
  CommentCreate: `mutation CommentCreate($input: CommentCreateInput!) {
    commentCreate(input: $input) {
      success
      comment { id issue { id identifier } }
    }
  }`,
  Comment: `query Comment($id: String!) {
    comment(id: $id) {
      id body url createdAt updatedAt
      user { id name displayName email }
      parent { id }
      issue { id identifier }
    }
  }`,
  IssueHistory: `query IssueHistory($issueId: String!, $first: Int, $after: String) {
    issue(id: $issueId) {
      id
      history(first: $first, after: $after) {
        nodes { id createdAt fromState { id name } toState { id name } actor { id name displayName email } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }`,
  IssueUpdate: `mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
    issueUpdate(id: $id, input: $input) {
      success
      issue { id identifier }
    }
  }`,
  CreateIssueRelation: `mutation CreateIssueRelation($input: IssueRelationCreateInput!) {
    issueRelationCreate(input: $input) {
      success
      issueRelation { id type issue { id identifier title } relatedIssue { id identifier title } }
    }
  }`,
  DeleteIssueRelation: `mutation DeleteIssueRelation($id: String!) {
    issueRelationDelete(id: $id) { success }
  }`,
}

// A field's value, null when the object has none.
function field(o: Obj, key: string): JsonValue {
  return o[key] ?? null
}

interface RawReply {
  status: number
  text: string
  body: Obj
}

async function rawGraphql(at: string, payload: Obj, key = SAM): Promise<RawReply> {
  const response = await fetch(`${at}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: key },
    body: JSON.stringify(payload),
  })
  const text = await response.text()
  return { status: response.status, text, body: obj(JSON.parse(text) as JsonValue) }
}

// One GraphQL operation, by its name, as the person whose email is `key`.
async function ask(at: string, operation: string, variables: Obj, key = SAM): Promise<Obj> {
  const query = DOCS[operation]
  if (query === undefined) throw new Error(`missing selftest document for ${operation}`)
  return (await rawGraphql(at, { query, variables }, key)).body
}

function data(reply: Obj): Obj {
  return obj(reply.data)
}

function errorOf(reply: Obj): string {
  const message = obj(arr(reply.errors)[0]).message
  return typeof message === 'string' ? message : ''
}

// The rows of a page, which a reply that failed has none of.
function nodesOf(page: JsonValue | undefined, reply: RawReply): JsonValue[] {
  const { nodes } = obj(page)
  if (reply.status !== 200 || errorOf(reply.body) !== '' || !Array.isArray(nodes)) {
    throw new Error(`filter request failed: ${String(reply.status)} ${reply.text}`)
  }
  return nodes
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
    'IssueComments resolves an issue identifier as well as its id',
    (await comments(at, 'PLAT-1')).length,
    seeded.length,
  )
  eq(
    'IssueComments reports an unknown issue id',
    errorOf(await ask(at, 'IssueComments', { issueId: 'iss_none', first: 10 })),
    'Entity not found: Issue',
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

// An issue's moves from the first, where the sim answers the last one first.
async function moves(at: string, issueId: string): Promise<JsonValue[]> {
  const found = obj(data(await ask(at, 'IssueHistory', { issueId })).issue)
  return [...arr(obj(found.history).nodes)].reverse().map((node) => {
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
    ).at(-1),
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
    'history reports an unknown issue id',
    errorOf(await ask(at, 'IssueHistory', { issueId: 'iss_none' })),
    'Entity not found: Issue',
  )
  const kept = await ask(at, 'IssueUpdate', { id: 'iss_plat_1', input: { stateId: [] } })
  const repaired = await ask(at, 'IssueUpdate', {
    id: 'iss_plat_1',
    input: { stateId: 'st_done' },
  })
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

// An issue's estimate and the times it entered a state, as a world's rows give
// them and as its moves change them.
async function lifecycle(at: string): Promise<void> {
  const load = async (rows: Obj): Promise<number> =>
    (
      await fetch(`${at}/_world/rows`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: SAM },
        body: JSON.stringify(rows),
      })
    ).status
  const read = async (id: string): Promise<JsonValue[]> => {
    const reply = await rawGraphql(at, {
      query: `query($id: String!) {
        issue(id: $id) { estimate startedAt completedAt canceledAt }
      }`,
      variables: { id },
    })
    if (errorOf(reply.body) !== '') return [errorOf(reply.body)]
    const issue = obj(data(reply.body).issue)
    return ['estimate', 'startedAt', 'completedAt', 'canceledAt'].map((key) => field(issue, key))
  }
  const put = async (id: string, input: Obj): Promise<JsonValue[]> => {
    const error = errorOf(await ask(at, 'IssueUpdate', { id, input }))
    return error === '' ? read(id) : [error]
  }
  const began = '2026-05-04T09:00:00.000Z'
  const ended = '2026-05-06T17:00:00.000Z'
  const now = '2026-06-19T00:00:00.000Z'
  const seeded = {
    teamId: 'team_web',
    title: 'Seeded',
    stateId: 'st_web_done',
    estimate: 3,
    startedAt: began,
    completedAt: ended,
  }
  const states = [
    ['st_web_triage', 'triage'],
    ['st_web_todo2', 'unstarted'],
    ['st_web_prog', 'started'],
    ['st_web_review', 'started'],
    ['st_web_shipped', 'completed'],
    ['st_web_no', 'canceled'],
    ['st_web_never', 'canceled'],
  ].map(([id, type]) => ({ teamId: 'team_web', id: id!, name: id!, type: type! }))
  eq(
    'a world states what an issue is estimated at and when it began and ended',
    [
      await load({
        states,
        issues: [
          { ...seeded, id: 'iss_life', identifier: 'WEB-90' },
          { ...seeded, id: 'iss_half', identifier: 'WEB-91', estimate: 0.5 },
        ],
      }),
      await read('iss_life'),
      (await read('iss_half'))[0] ?? null,
      await read('iss_plat_2'),
    ],
    [200, [3, began, ended, null], 0.5, [null, null, null, null]],
  )
  const move = (stateId: string | null): Promise<JsonValue[]> => put('iss_life', { stateId })
  eq(
    'each move keeps, sets or clears the times its state answers for',
    [
      await move('st_web_shipped'),
      await move('st_web_review'),
      await move('st_web_backlog'),
      await move('st_web_done'),
      await move('st_web_no'),
      await move('st_web_prog'),
      await move('st_web_todo2'),
      await move('st_web_triage'),
      await move('st_none'),
    ],
    [
      [3, began, ended, null],
      [3, began, null, null],
      [3, null, null, null],
      [3, null, now, null],
      [3, null, null, now],
      [3, now, null, null],
      [3, null, null, null],
      [3, null, null, null],
      [3, null, null, null],
    ],
  )
  await move('st_web_prog')
  eq('and none is left without a state', await move(null), [3, null, null, null])
  await move('st_web_done')
  await put('iss_life', { title: 'Renamed', estimate: 5 })
  eq('an update sets the estimate alone', await read('iss_life'), [5, null, now, null])
  eq('and clears it', (await put('iss_life', { estimate: null }))[0] ?? null, null)
  const link = { issueId: 'iss_life', relatedIssueId: 'iss_web_1', type: 'duplicate' }
  const made = obj(data(await ask(at, 'CreateIssueRelation', { input: link })).issueRelationCreate)
  const marked = await read('iss_life')
  await ask(at, 'DeleteIssueRelation', { id: field(obj(made.issueRelation), 'id') })
  eq(
    'a duplicate is canceled, and undoing that puts it in the default state',
    [marked, await read('iss_life'), (await moves(at, 'iss_life')).at(-1) ?? null],
    [
      [null, null, null, now],
      [null, null, null, null],
      ['Duplicate', 'Backlog'],
    ],
  )
  for (const estimate of [1, 64]) {
    eq(
      `${String(estimate)} is an estimate`,
      (await put('iss_life', { estimate }))[0] ?? null,
      estimate,
    )
  }
  const refusals: JsonValue[] = []
  for (const input of [
    { estimate: 65 },
    { estimate: -1 },
    { estimate: 0 },
    { stateId: 'duplicate_team_web' },
  ]) {
    for (const [name, variables] of [
      ['issueCreate', { input: { teamId: 'team_web', title: 'Refused', ...input } }],
      ['issueUpdate', { id: 'iss_life', input }],
    ] as const) {
      const type = name === 'issueCreate' ? 'IssueCreateInput' : 'IssueUpdateInput'
      const id = name === 'issueCreate' ? ['', ''] : ['$id: String!, ', 'id: $id, ']
      const reply = await rawGraphql(at, {
        query: `mutation(${id[0]}$input: ${type}!) { ${name}(${id[1]}input: $input) { success } }`,
        variables,
      })
      const error = obj(arr(obj(reply.body).errors)[0])
      refusals.push([error.message ?? null, obj(error.extensions).userPresentableMessage ?? null])
    }
  }
  const high = ['Argument Validation Error', 'estimate must not be greater than 64.']
  const low = ['Argument Validation Error', 'estimate must not be less than 0.']
  const zero = ['invalid issue estimate', "Team doesn't allow estimates to be 0."]
  eq('an estimate is 1 to 64, and no issue is made a duplicate', refusals, [
    high,
    high,
    low,
    low,
    zero,
    zero,
    ['invalid state', 'Cannot create an issue in a duplicate state.'],
    [
      'missing duplicate relation',
      'Issues can only be moved to a duplicate state when a duplicate issue relation exists.',
    ],
  ])
  for (const estimate of ['100', 2.5, true]) {
    const value = JSON.stringify(estimate)
    const whole =
      `Variable "$input" got invalid value ${value} at "input.estimate"; ` +
      `Int cannot represent non-integer value: ${value}`
    const input = { teamId: 'team_web', title: 'Refused', estimate }
    const mutation =
      'mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success } }'
    const made = await rawGraphql(at, { query: mutation, variables: { input } })
    eq(
      `${value} is no estimate`,
      [errorOf(made.body), ...(await put('iss_life', { estimate }))],
      [whole, whole],
    )
  }
  const create = async (stateId: string | null): Promise<JsonValue[]> => {
    const reply = await rawGraphql(at, {
      query: 'mutation($input: IssueCreateInput!) { issueCreate(input: $input) { issue { id } } }',
      variables: {
        input: {
          teamId: 'team_web',
          title: 'Made',
          estimate: 8,
          ...(stateId === null ? {} : { stateId }),
        },
      },
    })
    if (errorOf(reply.body) !== '') return [errorOf(reply.body)]
    return read(String(obj(obj(data(reply.body).issueCreate).issue).id))
  }
  eq(
    'an issue is made with an estimate and in the times of its state',
    [await create('st_web_prog'), await create('st_web_done'), await create(null)],
    [
      [8, now, null, null],
      [8, null, now, null],
      [8, null, null, null],
    ],
  )

  const past = (issueId: string, id: string, day: string, from: string, to: string): Obj => ({
    issueId,
    id,
    fromStateId: from,
    toStateId: to,
    actorId: 'usr_sam',
    createdAt: `2026-05-${day}T09:00:00.000Z`,
  })
  eq(
    'a world states the moves an issue made',
    [
      await load({
        issueHistories: [
          past('iss_half', 'iss_half-move-3', '04', 'st_web_todo2', 'st_web_prog'),
          past('iss_web_1', 'h_other', '05', 'st_web_todo2', 'st_web_prog'),
          past('iss_half', 'h_done', '06', 'st_web_prog', 'st_web_done'),
        ],
      }),
      await moves(at, 'iss_half'),
    ],
    [
      200,
      [
        ['st_web_todo2', 'st_web_prog'],
        ['st_web_prog', 'Done'],
      ],
    ],
  )
  await load({
    issueHistories: [past('iss_half', 'h_first', '01', 'st_web_triage', 'st_web_todo2')],
  })
  const page = async (after: JsonValue): Promise<JsonValue[]> => {
    const reply = await ask(at, 'IssueHistory', { issueId: 'iss_half', first: 2, after })
    const { nodes, pageInfo } = obj(obj(data(reply).issue).history)
    return [...arr(nodes).map((node) => field(obj(node), 'id')), obj(pageInfo).hasNextPage ?? null]
  }
  eq(
    'moves are listed newest first by when they were made, page by page',
    [await page(null), await page('iss_half-move-3')],
    [
      ['h_done', 'iss_half-move-3', true],
      ['h_first', false],
    ],
  )
  await put('iss_half', { stateId: 'st_web_review' })
  await put('iss_half', { stateId: 'st_web_done' })
  eq('and the moves made since come after them', await moves(at, 'iss_half'), [
    ['st_web_triage', 'st_web_todo2'],
    ['st_web_todo2', 'st_web_prog'],
    ['st_web_prog', 'Done'],
    ['Done', 'st_web_review'],
    ['st_web_review', 'Done'],
  ])

  const tie = { teamId: 'team_web', id: 'iss_tie', identifier: 'WEB-92', stateId: 'st_web_prog' }
  await load({
    issues: [tie],
    issueHistories: [
      { ...past('iss_tie', 'h_tie', '01', 'st_web_todo2', 'st_web_prog'), createdAt: now },
    ],
  })
  await put('iss_tie', { stateId: 'st_web_review' })
  eq('of two moves at one time the later is the newer', await moves(at, 'iss_tie'), [
    ['st_web_todo2', 'st_web_prog'],
    ['st_web_prog', 'st_web_review'],
  ])

  await load({
    issues: [{ ...tie, id: 'iss_fine', identifier: 'WEB-94' }],
    issueHistories: [
      {
        ...past('iss_fine', 'h_fine', '01', 'st_web_todo2', 'st_web_prog'),
        createdAt: now.replace('Z', '9Z'),
      },
    ],
  })
  await put('iss_fine', { stateId: 'st_web_review' })
  eq('nor is a move older by less than a millisecond', await moves(at, 'iss_fine'), [
    ['st_web_todo2', 'st_web_prog'],
    ['st_web_prog', 'st_web_review'],
  ])

  const ahead = '2026-11-20T09:00:00.000Z'
  await load({
    issues: [{ ...tie, id: 'iss_ahead', identifier: 'WEB-93' }],
    issueHistories: [
      { ...past('iss_ahead', 'h_ahead', '01', 'st_web_todo2', 'st_web_prog'), createdAt: ahead },
    ],
  })
  await put('iss_ahead', { stateId: 'st_web_review' })
  eq(
    'a move is never older than the one before it, even one dated past the clock',
    [await moves(at, 'iss_ahead'), await put('iss_ahead', { stateId: 'st_web_done' })],
    [
      [
        ['st_web_todo2', 'st_web_prog'],
        ['st_web_prog', 'st_web_review'],
      ],
      [null, ahead, ahead, null],
    ],
  )
  await load({ issues: [{ ...tie, id: 'iss_begun', identifier: 'WEB-95', startedAt: ahead }] })
  eq(
    'nor does an issue end before the start its row states',
    await put('iss_begun', { stateId: 'st_web_done' }),
    [null, ahead, ahead, null],
  )
  const copy = { issueId: 'iss_ahead', relatedIssueId: 'iss_web_1', type: 'duplicate' }
  const linked = obj(
    data(await ask(at, 'CreateIssueRelation', { input: copy })).issueRelationCreate,
  )
  const doubled = await read('iss_ahead')
  await ask(at, 'DeleteIssueRelation', { id: field(obj(linked.issueRelation), 'id') })
  eq(
    'nor is one a duplicate relation makes or undoes',
    [doubled, (await moves(at, 'iss_ahead')).slice(-2)],
    [
      [null, ahead, null, ahead],
      [
        ['Done', 'Duplicate'],
        ['Duplicate', 'Backlog'],
      ],
    ],
  )
}

// A world that starts at an epoch: its writes are made then, and come after the
// moves its rows state.
async function started(at: string): Promise<void> {
  const send = async (path: string, body: Obj): Promise<number> =>
    (
      await fetch(`${at}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: SAM },
        body: JSON.stringify(body),
      })
    ).status
  const past = (issueId: string, id: string, createdAt: string): Obj => ({
    issueId,
    id,
    createdAt,
    fromStateId: 'st_todo',
    toStateId: 'st_prog',
  })
  const reset = await send('/reset', { epoch: '2026-12-01T00:00:00.000Z' })
  const issue = {
    teamId: 'team_web',
    id: 'iss_shut',
    identifier: 'WEB-80',
    stateId: 'st_web_never',
    canceledAt: '2026-11-02T00:00:00.000Z',
  }
  const states = ['st_web_never', 'st_web_no'].map((id) => ({
    teamId: 'team_web',
    id,
    name: id,
    type: 'canceled',
  }))
  const issueHistories = [
    past('iss_plat_1', 'iss_plat_1-move-2', '2026-11-01T10:00:00+02:00'),
    past('iss_plat_2', 'iss_plat_1-move-3', '2026-11-01T09:00:00Z'),
    past('iss_plat_1', 'h_late', '2026-11-01T09:00:00Z'),
  ]
  const loaded = await send('/_world/rows', { states, issues: [issue], issueHistories })
  const ids = async (): Promise<JsonValue[]> => {
    const found = obj(data(await ask(at, 'IssueHistory', { issueId: 'iss_plat_1' })).issue)
    return arr(obj(found.history).nodes).map((node) => field(obj(node), 'id'))
  }
  eq(
    'moves are in order of time, whatever zone states it',
    [reset, loaded, await ids()],
    [200, 200, ['h_late', 'iss_plat_1-move-2']],
  )
  const made = await ask(at, 'IssueUpdate', { id: 'iss_plat_1', input: { stateId: 'st_done' } })
  await ask(at, 'IssueUpdate', { id: 'iss_shut', input: { stateId: 'st_web_no' } })
  eq(
    'a move is made at the time of the world, under an id no row holds',
    [errorOf(made), await ids()],
    ['', ['iss_plat_1-move-4', 'h_late', 'iss_plat_1-move-2']],
  )
  const reply = await rawGraphql(at, {
    query: `{
      done: issue(id: "iss_plat_1") { updatedAt completedAt history(first: 1) { nodes { createdAt } } }
      shut: issue(id: "iss_shut") { canceledAt }
    }`,
  })
  const { done, shut } = data(reply.body)
  const when = '2026-12-01T00:00:01.000Z'
  eq(
    'one write has one time, and an issue canceled already keeps when it was',
    [done, shut] as JsonValue,
    [
      { updatedAt: when, completedAt: when, history: { nodes: [{ createdAt: when }] } },
      { canceledAt: '2026-11-02T00:00:00.000Z' },
    ],
  )
}

async function projection(at: string): Promise<void> {
  const fullTeams = await rawGraphql(at, {
    query: `query Teams {
      teams {
        nodes { id key name description timezone updatedAt states { nodes { id name type } } }
        pageInfo { hasNextPage endCursor }
      }
    }`,
  })
  const narrowTeams = await rawGraphql(at, {
    query: 'query Teams { teams { nodes { id name } } }',
  })
  check(
    'narrow Teams drops wire bytes by >60% and omits unrequested fields',
    narrowTeams.text.length < fullTeams.text.length * 0.4,
    `${String(narrowTeams.text.length)}B vs ${String(fullTeams.text.length)}B`,
  )
  const firstTeam = obj(arr(obj(data(narrowTeams.body).teams).nodes)[0])
  eq('narrow Teams keeps only id and name', Object.keys(firstTeam), ['id', 'name'])

  const byName = await rawGraphql(at, {
    query: `query ResolveTeam($reference: String!) {
      teams(filter: {or: [{key: {eqIgnoreCase: $reference}}, {name: {eqIgnoreCase: $reference}}]}) {
        nodes { id }
      }
    }`,
    variables: { reference: 'platform' },
  })
  eq('a team reference matches a key or name regardless of case', data(byName.body), {
    teams: { nodes: [{ id: 'team_plat' }] },
  })

  const fullIssues = await rawGraphql(at, {
    query: `query TeamIssues($teamId: String!) {
      team(id: $teamId) {
        issues {
          nodes {
            id identifier title description priority dueDate url createdAt updatedAt
            parent { id identifier }
            team { id key name }
            state { id name }
            project { id name }
            cycle { id name number }
            assignee { id name email }
            creator { id name email }
            labels { nodes { id name } }
          }
          pageInfo { hasNextPage endCursor }
        }
      }
    }`,
    variables: { teamId: 'team_plat' },
  })
  const narrowIssues = await rawGraphql(at, {
    query:
      'query TeamIssues($teamId: String!) { team(id: $teamId) { issues { nodes { id identifier } } } }',
    variables: { teamId: 'team_plat' },
  })
  check(
    'narrow TeamIssues drops wire bytes by >60%',
    narrowIssues.text.length < fullIssues.text.length * 0.4,
    `${String(narrowIssues.text.length)}B vs ${String(fullIssues.text.length)}B`,
  )
  const narrowNode = obj(arr(obj(obj(data(narrowIssues.body).team).issues).nodes)[0])
  eq('narrow TeamIssues keeps only id and identifier', Object.keys(narrowNode), [
    'id',
    'identifier',
  ])

  const noProject = await rawGraphql(at, {
    query: `query TeamIssues($teamId: String!) {
      team(id: $teamId) {
        issues { nodes { id identifier title state { id name } url } pageInfo { hasNextPage endCursor } }
      }
    }`,
    variables: { teamId: 'team_plat' },
  })
  const noProjectNodes = arr(obj(obj(data(noProject.body).team).issues).nodes).map(obj)
  check(
    'dropping project { id } omits project from every TeamIssues node',
    noProjectNodes.length > 0 && noProjectNodes.every((n) => !Object.hasOwn(n, 'project')),
  )

  const cycleWithUrl = await rawGraphql(at, {
    query:
      'query TeamCycles($teamId: String!) { team(id: $teamId) { cycles { nodes { id url } } } }',
    variables: { teamId: 'team_plat' },
  })
  eq(
    'cycleNode emits url when selected',
    arr(obj(obj(data(cycleWithUrl.body).team).cycles).nodes)[0],
    { id: 'cyc_1', url: 'https://linear.app/strukto/cycle/1' },
  )
  const cycleWithoutUrl = await rawGraphql(at, {
    query:
      'query TeamCycles($teamId: String!) { team(id: $teamId) { cycles { nodes { id name } } } }',
    variables: { teamId: 'team_plat' },
  })
  eq(
    'cycleNode omits url when not selected',
    Object.keys(obj(arr(obj(obj(data(cycleWithoutUrl.body).team).cycles).nodes)[0])),
    ['id', 'name'],
  )

  const details = await rawGraphql(at, {
    query: `{
      issue(id: "PLAT-1") {
        branchName
        cycle { number isActive }
        team { activeCycle { number } }
        comments(first: 1, orderBy: createdAt) { nodes { id } pageInfo { hasNextPage } }
      }
    }`,
  })
  eq('issue details project the active cycle and paginated comments', data(details.body), {
    issue: {
      branchName: 'plat-1-add-the-search-api',
      cycle: { number: 2, isActive: true },
      team: { activeCycle: { number: 2 } },
      comments: { nodes: [{ id: 'cmt_plat1_1' }], pageInfo: { hasNextPage: true } },
    },
  })

  const search = await rawGraphql(at, {
    query: `{
      plain: searchIssues(term: "stubbed") { nodes { id } }
      comments: searchIssues(term: "stubbed", includeComments: true) { nodes { id } }
      otherTeam: searchIssues(term: "stubbed", includeComments: true, filter: { team: { key: { eq: "WEB" } } }) { nodes { id } }
    }`,
  })
  eq('search opts into comments and honors team scope', data(search.body), {
    plain: { nodes: [] },
    comments: { nodes: [{ id: 'iss_plat_1' }] },
    otherTeam: { nodes: [] },
  })

  // Aliases, named fragments, inline fragments, @include/@skip, variable defaults, operationName.
  const multiDoc = `
    fragment IssueCore on Issue {
      key: identifier
      ... on Issue { state { stateName: name } }
    }
    query Teams($first: Int = 1) {
      teams(first: $first) { nodes { teamKey: key } }
    }
    query Issue($issueId: String!, $withUrl: Boolean = true, $hideTitle: Boolean = true) {
      issue(id: $issueId) {
        __typename
        ...IssueCore
        title @skip(if: $hideTitle)
        url @include(if: $withUrl)
      }
    }
  `
  const pickedTeams = await rawGraphql(at, { query: multiDoc, operationName: 'Teams' })
  eq(
    'operationName selects Teams and applies variable default $first = 1',
    arr(obj(data(pickedTeams.body).teams).nodes),
    [{ teamKey: 'PLAT' }],
  )
  const pickedIssue = await rawGraphql(at, {
    query: multiDoc,
    operationName: 'Issue',
    variables: { issueId: 'iss_plat_1', hideTitle: false },
  })
  eq(
    'aliases, fragments, inline fragments, __typename, @include and @skip work',
    data(pickedIssue.body).issue,
    {
      __typename: 'Issue',
      key: 'PLAT-1',
      state: { stateName: 'Duplicate' },
      title: 'Add the search API',
      url: 'https://linear.app/strukto/issue/PLAT-1',
    },
  )
  const hiddenIssue = await rawGraphql(at, {
    query: multiDoc,
    operationName: 'Issue',
    variables: { issueId: 'iss_plat_1', withUrl: false },
  })
  eq(
    '@skip(if: true) and @include(if: false) omit fields from the projected object',
    data(hiddenIssue.body).issue,
    {
      __typename: 'Issue',
      key: 'PLAT-1',
      state: { stateName: 'Duplicate' },
    },
  )

  // Raw verbatim overlay (non-scalar JSON value stored in a scalar field) passes through unchanged.
  const beforeVerbatim = await rawGraphql(at, {
    query: 'query Issue($issueId: String!) { issue(id: $issueId) { id title } }',
    variables: { issueId: 'iss_plat_2' },
  })
  const origTitle = obj(data(beforeVerbatim.body).issue).title ?? null
  await rawGraphql(at, {
    query:
      'mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }',
    variables: { id: 'iss_plat_2', input: { title: ['verbatim', 'list'] } },
  })
  const verbatimRead = await rawGraphql(at, {
    query: 'query Issue($issueId: String!) { issue(id: $issueId) { id title } }',
    variables: { issueId: 'iss_plat_2' },
  })
  eq(
    'verbatim non-scalar overlay value in a scalar field passes through unchanged',
    obj(data(verbatimRead.body).issue).title,
    ['verbatim', 'list'],
  )
  await rawGraphql(at, {
    query:
      'mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }',
    variables: { id: 'iss_plat_2', input: { title: origTitle } },
  })

  // linear-cli v3.1.0 relation documents (GetIssueId, ListIssueRelations, FindIssueRelation).
  const cliGetId = await rawGraphql(at, {
    query: 'query GetIssueId($id: String!) { issue(id: $id) { id } }',
    variables: { id: 'PLAT-1' },
  })
  eq('linear-cli GetIssueId document succeeds', data(cliGetId.body), {
    issue: { id: 'iss_plat_1' },
  })
  const cliListRel = await rawGraphql(at, {
    query: `query ListIssueRelations($issueId: String!) {
      issue(id: $issueId) {
        id identifier title
        relations(first: 100) { nodes { id type relatedIssue { identifier title } } pageInfo { hasNextPage endCursor } }
        inverseRelations(first: 100) { nodes { id type issue { identifier title } } pageInfo { hasNextPage endCursor } }
      }
    }`,
    variables: { issueId: 'iss_plat_1' },
  })
  eq('linear-cli ListIssueRelations returns 200', cliListRel.status, 200)
  eq('linear-cli ListIssueRelations has no errors', errorOf(cliListRel.body), '')
  eq(
    'linear-cli ListIssueRelations resolves issue id',
    obj(data(cliListRel.body).issue).id,
    'iss_plat_1',
  )
  check(
    'linear-cli ListIssueRelations returns relation connection arrays',
    Array.isArray(obj(obj(data(cliListRel.body).issue).relations).nodes) &&
      Array.isArray(obj(obj(data(cliListRel.body).issue).inverseRelations).nodes),
  )
  const cliFindRel = await rawGraphql(at, {
    query: `query FindIssueRelation($issueId: String!, $first: Int!, $after: String) {
      issue(id: $issueId) { relations(first: $first, after: $after) { nodes { id type relatedIssue { id } } pageInfo { hasNextPage endCursor } } }
    }`,
    variables: { issueId: 'iss_plat_1', first: 100, after: null },
  })
  eq('linear-cli FindIssueRelation returns 200', cliFindRel.status, 200)
  eq('linear-cli FindIssueRelation has no errors', errorOf(cliFindRel.body), '')
  check(
    'linear-cli FindIssueRelation returns relation nodes array',
    Array.isArray(obj(obj(data(cliFindRel.body).issue).relations).nodes),
  )

  // Skipped duplicate selection does not leak fields into merged results.
  const skippedDup = await rawGraphql(at, {
    query: 'query Teams { teams { nodes { id } nodes @skip(if: true) { name } } }',
  })
  eq('skipped duplicate selection does not leak fields', skippedDup.status, 200)
  eq(
    'skipped duplicate selection omits skipped subfields',
    Object.keys(obj(arr(obj(data(skippedDup.body).teams).nodes)[0])).sort(),
    ['id'],
  )

  // Field arguments (literals and renamed variables) bind to handler variables.
  const literalFirst = await rawGraphql(at, {
    query: 'query Teams { teams(first: 1) { nodes { key } } }',
  })
  eq(
    'teams(first: 1) literal argument limits rows',
    arr(obj(data(literalFirst.body).teams).nodes),
    [{ key: 'PLAT' }],
  )
  const renamedVarMutation = await rawGraphql(at, {
    query:
      'mutation IssueUpdate($target: String!, $patch: IssueUpdateInput!) { issueUpdate(id: $target, input: $patch) { success issue { id identifier } } }',
    variables: { target: 'iss_plat_1', patch: { priority: 2 } },
  })
  eq(
    'renamed mutation variables bind via AST arguments',
    obj(data(renamedVarMutation.body).issueUpdate),
    { success: true, issue: { id: 'iss_plat_1', identifier: 'PLAT-1' } },
  )
  const afterRenamedUpdate = await rawGraphql(at, {
    query: 'query Issue($target: String!) { issue(id: $target) { id priority } }',
    variables: { target: 'iss_plat_1' },
  })
  eq(
    'renamed mutation variables persisted priority update',
    obj(data(afterRenamedUpdate.body).issue),
    { id: 'iss_plat_1', priority: 2 },
  )
  const unranked = await rawGraphql(at, {
    query:
      'mutation Clear($target: String!, $patch: IssueUpdateInput!) { issueUpdate(id: $target, input: $patch) { issue { priority priorityLabel } } }',
    variables: { target: 'iss_plat_1', patch: { priority: null } },
  })
  eq(
    'an issue without a priority has the priority 0',
    obj(obj(data(unranked.body).issueUpdate).issue),
    { priority: 0, priorityLabel: 'No priority' },
  )

  // Lone anonymous query and multiple active root aliases execute independently.
  const anonQuery = await rawGraphql(at, {
    query: '{ teams(first: 1) { nodes { key } } }',
  })
  eq('lone anonymous query routes and projects', data(anonQuery.body), {
    teams: { nodes: [{ key: 'PLAT' }] },
  })
  const multiRoot = await rawGraphql(at, {
    query:
      'query Teams { one: teams(first: 1) { nodes { key } } two: teams(first: 2) { nodes { key } } }',
  })
  eq('multiple active root aliases execute with distinct arguments', data(multiRoot.body), {
    one: { nodes: [{ key: 'PLAT' }] },
    two: { nodes: [{ key: 'PLAT' }, { key: 'WEB' }] },
  })

  // Node interface fragments and searchIssues __typename values.
  const nodeFrag = await rawGraphql(at, {
    query: 'query Teams { teams(first: 1) { nodes { ... on Node { id } } } }',
  })
  eq('... on Node fragment spreads match entity types', data(nodeFrag.body), {
    teams: { nodes: [{ id: 'team_plat' }] },
  })
  const searchTypeNames = await rawGraphql(at, {
    query:
      'query IssueSearch($term: String!) { searchIssues(term: $term) { __typename nodes { __typename id } } }',
    variables: { term: 'search' },
  })
  eq(
    'searchIssues emits IssueSearchPayload and IssueSearchResult __typename',
    data(searchTypeNames.body),
    {
      searchIssues: {
        __typename: 'IssueSearchPayload',
        nodes: [{ __typename: 'IssueSearchResult', id: 'iss_plat_1' }],
      },
    },
  )

  // __proto__ alias is emitted as an own JSON property without prototype mutation.
  const protoAlias = await rawGraphql(at, {
    query: 'query Teams { teams(first: 1) { nodes { __proto__: key } } }',
  })
  eq('__proto__ alias returns 200', protoAlias.status, 200)
  check(
    '__proto__ alias serializes as an own JSON property',
    protoAlias.text.includes('"__proto__":"PLAT"'),
    protoAlias.text,
  )

  // Skipped root mutation does not execute.
  const skippedMutation = await rawGraphql(at, {
    query:
      'mutation IssueCreate($input: IssueCreateInput!, $run: Boolean!) { issueCreate(input: $input) @include(if: $run) { success } }',
    variables: { input: { teamId: 'team_plat', title: 'should not exist' }, run: false },
  })
  eq('skipped root mutation returns empty data without executing', skippedMutation.body, {
    data: {},
  })
  const afterSkip = await rawGraphql(at, {
    query:
      'query TeamIssues($teamId: String!) { team(id: $teamId) { issues { nodes { title } } } }',
    variables: { teamId: 'team_plat' },
  })
  const afterSkipNodes = arr(obj(obj(data(afterSkip.body).team).issues).nodes)
  check(
    'skipped root mutation wrote no issue',
    afterSkipNodes.length >= 2 && afterSkipNodes.every((n) => obj(n).title !== 'should not exist'),
  )

  // Omitted variable inside input object preserves stored value; explicit null clears it.
  const beforeInputVar = await rawGraphql(at, {
    query: 'query Issue($id: String!) { issue(id: $id) { title description } }',
    variables: { id: 'iss_plat_1' },
  })
  const origPlat1Title = obj(data(beforeInputVar.body).issue).title ?? null
  const origPlat1Desc = obj(data(beforeInputVar.body).issue).description ?? null
  const omittedVarUpdate = await rawGraphql(at, {
    query:
      'mutation IssueUpdate($title: String) { issueUpdate(id: "iss_plat_1", input: { title: $title, description: "review desc" }) { success issue { id title description } } }',
    variables: {},
  })
  eq('omitted input variable does not clear existing field', omittedVarUpdate.status, 200)
  eq(
    'omitted input variable preserves title and updates description',
    obj(obj(data(omittedVarUpdate.body).issueUpdate).issue),
    { id: 'iss_plat_1', title: origPlat1Title, description: 'review desc' },
  )
  const explicitNullUpdate = await rawGraphql(at, {
    query:
      'mutation IssueUpdate($title: String) { issueUpdate(id: "iss_plat_1", input: { title: $title }) { success issue { id title } } }',
    variables: { title: null },
  })
  eq(
    'explicit null input variable clears existing field',
    obj(obj(data(explicitNullUpdate.body).issueUpdate).issue),
    { id: 'iss_plat_1', title: null },
  )
  await rawGraphql(at, {
    query:
      'mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }',
    variables: { id: 'iss_plat_1', input: { title: origPlat1Title, description: origPlat1Desc } },
  })

  // Distinct connection aliases paginate independently, mixed roots execute, and fragments narrow from Node / Query.
  const aliasedConnections = await rawGraphql(at, {
    query:
      'query TeamIssues { team(id: "team_plat") { a: issues(first: 1) { nodes { id } } b: issues(first: 2) { nodes { id } } } }',
  })
  eq(
    'distinct connection aliases paginate independently (a length)',
    arr(obj(obj(data(aliasedConnections.body).team).a).nodes).length,
    1,
  )
  eq(
    'distinct connection aliases paginate independently (b length)',
    arr(obj(obj(data(aliasedConnections.body).team).b).nodes).length,
    2,
  )

  const mixedRoots = await rawGraphql(at, {
    query: 'query Teams { teams(first: 1) { nodes { key } } viewer { email } }',
  })
  eq('named query executes multiple distinct root fields', mixedRoots.status, 200)
  check(
    'mixed root query returns both teams and viewer',
    arr(obj(data(mixedRoots.body).teams).nodes).length === 1 &&
      typeof obj(data(mixedRoots.body).viewer).email === 'string',
  )

  const nodeNarrow = await rawGraphql(at, {
    query:
      'fragment N on Node { id ... on Team { name } } query Teams { teams(first: 1) { nodes { ...N } } }',
  })
  eq('concrete inline fragment inside Node fragment succeeds', data(nodeNarrow.body), {
    teams: { nodes: [{ id: 'team_plat', name: 'Platform' }] },
  })

  const queryFrag = await rawGraphql(at, {
    query:
      'fragment Q on Query { team(id: "team_plat") { issues(first: 1) { nodes { id } } } } query { ...Q }',
  })
  eq('Query fragment wrapping team.issues succeeds', queryFrag.status, 200)
  eq(
    'Query fragment resolves team.issues',
    arr(obj(obj(data(queryFrag.body).team).issues).nodes).length,
    1,
  )

  const issueWithComments = await rawGraphql(at, {
    query:
      'query Issue($issueId: String!) { issue(id: $issueId) { id comments(first: 10) { nodes { id } } } }',
    variables: { issueId: 'iss_plat_1' },
  })
  eq(
    'issue root can select both scalar fields and comments connection',
    issueWithComments.status,
    200,
  )
  check(
    'issue comments connection returns nodes array',
    Array.isArray(obj(obj(data(issueWithComments.body).issue).comments).nodes),
  )

  // Missing team returns team: null (not a placeholder with null required fields).
  const missingTeam = await rawGraphql(at, {
    query: '{ team(id: "absent") { id states { nodes { id } } labels { nodes { id } } } }',
  })
  eq('a missing team resolves to null', data(missingTeam.body), { team: null })
  const missingIssue = await rawGraphql(at, { query: '{ lost: issue(id: "ABS-999") { id } }' })
  eq(
    'a missing issue is an execution error at its alias',
    [
      missingIssue.status,
      missingIssue.body.data === null,
      errorOf(missingIssue.body),
      obj(arr(missingIssue.body.errors)[0]).path ?? null,
    ],
    [200, true, 'Entity not found: Issue', ['lost']],
  )

  // Singleton list coercion for project.id.in and project.id.eq predicate both filter accurately.
  const singletonIn = await rawGraphql(at, {
    query:
      '{ team(id: "team_plat") { issues(filter: { project: { id: { in: "prj_search" } } }) { nodes { id } } } }',
  })
  eq(
    'singleton project.id.in filters instead of broadening',
    arr(obj(obj(data(singletonIn.body).team).issues).nodes),
    [{ id: 'iss_plat_1' }],
  )
  const projectEq = await rawGraphql(at, {
    query:
      '{ team(id: "team_plat") { issues(filter: { project: { id: { eq: "prj_search" } } }) { nodes { id } } } }',
  })
  eq(
    'project.id.eq predicate filters accurately',
    arr(obj(obj(data(projectEq.body).team).issues).nodes),
    [{ id: 'iss_plat_1' }],
  )

  // Root issues and users lookups return non-null pageInfo when selected.
  const lookupPageInfo = await rawGraphql(at, {
    query:
      '{ issues(filter: { team: { key: { eq: "PLAT" } }, number: { eq: 1 } }) { nodes { id } pageInfo { hasNextPage endCursor } } users(filter: { email: { eq: "alice@example.com" } }) { nodes { id } pageInfo { hasNextPage endCursor } } }',
  })
  eq('issues lookup returns non-null pageInfo', obj(data(lookupPageInfo.body).issues).pageInfo, {
    hasNextPage: false,
    endCursor: 'iss_plat_1',
  })
  check(
    'users lookup returns non-null pageInfo',
    obj(obj(data(lookupPageInfo.body).users).pageInfo).hasNextPage === false,
  )

  // Relation target title preserves verbatim overlay regardless of field selection order.
  const relCreated = await rawGraphql(at, {
    query:
      'mutation CreateIssueRelation($input: IssueRelationCreateInput!) { issueRelationCreate(input: $input) { success issueRelation { id } } }',
    variables: { input: { issueId: 'iss_plat_2', relatedIssueId: 'iss_plat_1', type: 'related' } },
  })
  const relId = obj(obj(data(relCreated.body).issueRelationCreate).issueRelation).id
  await rawGraphql(at, {
    query:
      'mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }',
    variables: { id: 'iss_plat_1', input: { title: ['overlay'] } },
  })
  const relTitleFirst = await rawGraphql(at, {
    query:
      '{ issue(id: "iss_plat_2") { relations { nodes { relatedIssue { title description } } } } }',
  })
  const relDescFirst = await rawGraphql(at, {
    query:
      '{ issue(id: "iss_plat_2") { relations { nodes { relatedIssue { description title } } } } }',
  })
  eq(
    'relation relatedIssue.title preserves overlay when selected before description',
    obj(arr(obj(obj(data(relTitleFirst.body).issue).relations).nodes)[0]).relatedIssue,
    { title: ['overlay'], description: origPlat1Desc },
  )
  eq(
    'relation relatedIssue.title preserves overlay when selected after description',
    obj(arr(obj(obj(data(relDescFirst.body).issue).relations).nodes)[0]).relatedIssue,
    { description: origPlat1Desc, title: ['overlay'] },
  )
  await rawGraphql(at, {
    query:
      'mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }',
    variables: { id: 'iss_plat_1', input: { title: origPlat1Title } },
  })
  await rawGraphql(at, {
    query:
      'mutation DeleteIssueRelation($id: String!) { issueRelationDelete(id: $id) { success } }',
    variables: { id: relId ?? '' },
  })

  // Preflight rejects invalid nested directive variable BEFORE executing mutation.
  const badNestedDir = await rawGraphql(at, {
    query:
      'mutation M($flag: Boolean!) { issueUpdate(id: "iss_plat_1", input: { title: "should not write" }) { success @include(if: $flag) } }',
    variables: { flag: 'true' },
  })
  check(
    'bad nested directive runtime variable fails with 400 before mutation writes',
    badNestedDir.status === 400 && errorOf(badNestedDir.body) !== '',
    `${String(badNestedDir.status)} ${errorOf(badNestedDir.body)}`,
  )
  const nullNestedDir = await rawGraphql(at, {
    query:
      'mutation M($flag: Boolean = true) { issueUpdate(id: "iss_plat_1", input: { title: "should not write" }) { success @include(if: $flag) } }',
    variables: { flag: null },
  })
  check(
    'null nested directive variable fails with 400 before mutation writes',
    nullNestedDir.status === 400 && errorOf(nullNestedDir.body) !== '',
    `${String(nullNestedDir.status)} ${errorOf(nullNestedDir.body)}`,
  )
  const skippedThenBadDir = await rawGraphql(at, {
    query:
      'mutation M($flag: Boolean!) { issueUpdate(id: "iss_plat_1", input: { title: "should not write" }) { success @skip(if: true) @include(if: $flag) } }',
    variables: { flag: 'true' },
  })
  check(
    'earlier @skip(if: true) does not hide invalid Boolean on @include(if: $flag)',
    skippedThenBadDir.status === 400 && errorOf(skippedThenBadDir.body) !== '',
    `${String(skippedThenBadDir.status)} ${errorOf(skippedThenBadDir.body)}`,
  )
  const badSecondMutationVar = await rawGraphql(at, {
    query:
      'mutation M($id: String!) { first: issueUpdate(id: "iss_plat_1", input: { title: "should not write" }) { success } second: issueUpdate(id: $id, input: { title: "unused" }) { success } }',
    variables: { id: 42 },
  })
  check(
    'invalid String variable fails with 400 before first mutation writes',
    badSecondMutationVar.status === 400 && errorOf(badSecondMutationVar.body) !== '',
    `${String(badSecondMutationVar.status)} ${errorOf(badSecondMutationVar.body)}`,
  )
  const nullDefaultRequiredArg = await rawGraphql(at, {
    query:
      'mutation M($id: String = "iss_plat_2") { first: issueUpdate(id: "iss_plat_1", input: { title: "should not write" }) { success } second: issueUpdate(id: $id, input: { title: "unused" }) { success } }',
    variables: { id: null },
  })
  check(
    'explicit null at required argument fails with 400 before first mutation writes',
    nullDefaultRequiredArg.status === 400 && errorOf(nullDefaultRequiredArg.body) !== '',
    `${String(nullDefaultRequiredArg.status)} ${errorOf(nullDefaultRequiredArg.body)}`,
  )
  const skippedNullRequiredArg = await rawGraphql(at, {
    query: 'query Q($id: String = "x") { __typename issue(id: $id) @skip(if: true) { id } }',
    variables: { id: null },
  })
  eq(
    'skipped field with null at required argument succeeds and returns active selections',
    data(skippedNullRequiredArg.body),
    { __typename: 'Query' },
  )
  const skippedThenActiveFrag = await rawGraphql(at, {
    query:
      'fragment F on Query { teams(first: 1) { nodes { key } } } query Q { ...F @skip(if: true) ...F }',
  })
  eq(
    'skipped fragment spread does not prevent binding when same fragment is spread actively',
    data(skippedThenActiveFrag.body),
    { teams: { nodes: [{ key: 'PLAT' }] } },
  )
  const misspelledFilterVar = await rawGraphql(at, {
    query:
      'query TeamIssues($teamId: String!, $filter: IssueFilter!) { team(id: $teamId) { issues(filter: $filter) { nodes { id } } } }',
    variables: { teamId: 'team_plat', filter: { bogus: 1 } },
  })
  check(
    'misspelled field inside IssueFilter variable fails with 400',
    misspelledFilterVar.status === 400 && errorOf(misspelledFilterVar.body) !== '',
    `${String(misspelledFilterVar.status)} ${errorOf(misspelledFilterVar.body)}`,
  )
  const afterPreflightFail = await rawGraphql(at, {
    query: '{ issue(id: "iss_plat_1") { title } }',
  })
  eq(
    'preflight directive and variable failures leave issue row unchanged',
    obj(data(afterPreflightFail.body).issue).title,
    origPlat1Title,
  )

  // Numeric ID coercion, non-truncating Float number.eq, root issues filter + first:0, and unfiltered documents.
  const intIdFilter = await rawGraphql(at, {
    query:
      '{ team(id: "team_plat") { issues(filter: { project: { id: { eq: 123 } } }) { nodes { id } } } }',
  })
  eq(
    'integer ID comparator coerces to string instead of broadening',
    arr(obj(obj(data(intIdFilter.body).team).issues).nodes),
    [],
  )
  const fracNumberFilter = await rawGraphql(at, {
    query: '{ team(id: "team_plat") { issues(filter: { number: { eq: 1.5 } }) { nodes { id } } } }',
  })
  eq(
    'fractional number.eq is refused on nested issues',
    [
      fracNumberFilter.status,
      errorOf(fracNumberFilter.body),
      obj(arr(fracNumberFilter.body.errors)[0]).path ?? null,
    ],
    [200, 'Argument Validation Error', ['team', 'issues']],
  )
  const rootIssuesProjectFilter = await rawGraphql(at, {
    query:
      '{ issues(filter: { team: { key: { eq: "PLAT" } }, number: { eq: 1 }, project: { id: { eq: "absent" } } }) { nodes { id } } }',
  })
  eq(
    'root issues enforces project filter predicate',
    arr(obj(data(rootIssuesProjectFilter.body).issues).nodes),
    [],
  )
  const rootIssuesFirstZero = await rawGraphql(at, {
    query:
      '{ issues(filter: { team: { key: { eq: "PLAT" } }, number: { eq: 1 } }, first: 0) { nodes { id } } }',
  })
  eq(
    'root issues honors first: 0 pagination',
    arr(obj(data(rootIssuesFirstZero.body).issues).nodes),
    [],
  )
  const unfilteredDocs = await rawGraphql(at, {
    query: '{ documents { nodes { id } } }',
  })
  check(
    'unfiltered documents returns fixture documents',
    arr(obj(data(unfilteredDocs.body).documents).nodes).length >= 1,
  )
  const issueLabelPageInfo = await rawGraphql(at, {
    query:
      '{ issue(id: "iss_plat_1") { labels { nodes { id } pageInfo { hasNextPage endCursor } } } }',
  })
  check(
    'issue labels connection returns populated pageInfo',
    obj(obj(obj(data(issueLabelPageInfo.body).issue).labels).pageInfo).hasNextPage === false,
  )

  // Exponential fragment fan-out across nested fields hits preflight work budget promptly.
  const fanoutFrags = Array.from({ length: 14 }, (_, i) =>
    i === 13
      ? 'fragment B13 on Issue { id }'
      : `fragment B${String(i)} on Issue { a: parent { ...B${String(i + 1)} } b: parent { ...B${String(i + 1)} } c: parent { ...B${String(i + 1)} } d: parent { ...B${String(i + 1)} } e: parent { ...B${String(i + 1)} } }`,
  ).join(' ')
  const fanoutRes = await rawGraphql(at, {
    query: `${fanoutFrags} query Fanout { issue(id: "missing") { ...B0 } }`,
  })
  check(
    'exponential fragment fan-out is rejected by preflight visit budget',
    fanoutRes.status === 400 && errorOf(fanoutRes.body).includes('complexity'),
    `${String(fanoutRes.status)} ${errorOf(fanoutRes.body)}`,
  )

  // Deep fragment-only chain exceeding MAX_DEPTH fails cleanly.
  const deepFrags = Array.from({ length: 34 }, (_, i) =>
    i === 33
      ? 'fragment F33 on Team { id }'
      : `fragment F${String(i)} on Team { ...F${String(i + 1)} }`,
  ).join(' ')

  // Error cases: syntax error, unknown field, wrong op kind, missing sub-selection, scalar sub-selection,
  // cyclic fragment, directives, variable validation, argument validation, unselected op validation, depth.
  const errorCases: Array<[string, Obj]> = [
    ['syntax error returns GraphQL errors', { query: 'query Teams { ' }],
    [
      'subscription operation returns GraphQL errors',
      { query: 'subscription S { teams(first: 1) { nodes { id } } }' },
    ],
    [
      'unselected subscription operation returns GraphQL errors',
      {
        query:
          'query Teams { teams(first: 1) { nodes { id } } } subscription S { teams(first: 1) { nodes { id } } }',
        operationName: 'Teams',
      },
    ],
    [
      'introspection __schema returns GraphQL errors',
      { query: '{ __schema { queryType { name } } }' },
    ],
    [
      'unknown field returns GraphQL errors',
      { query: 'query Teams { teams { nodes { bogusField } } }' },
    ],
    [
      'wrong operation kind returns GraphQL errors',
      {
        query:
          'query IssueCreate($input: IssueCreateInput!) { issueCreate(input: $input) { success } }',
        variables: { input: { teamId: 'team_plat', title: 'bad' } },
      },
    ],
    [
      'missing sub-selection on object returns GraphQL errors',
      { query: 'query Teams { teams { nodes } }' },
    ],
    [
      'sub-selection on scalar returns GraphQL errors',
      { query: 'query Teams { teams { nodes { id { nope } } } }' },
    ],
    [
      'cyclic fragment returns GraphQL errors',
      {
        query:
          'fragment A on Team { ...B } fragment B on Team { ...A } query Teams { teams { nodes { ...A } } }',
      },
    ],
    [
      'unknown fragment inside non-matching inline fragment returns GraphQL errors',
      {
        query: 'query Teams { teams { nodes { id ... on User { ...MissingFragment } } } }',
      },
    ],
    [
      'invalid field inside Node inline fragment returns GraphQL errors even when concrete sibling selects it',
      {
        query: 'query Teams { teams(first: 1) { nodes { name ... on Node { name } } } }',
      },
    ],
    [
      'conflicting alias with skipped selection returns GraphQL errors',
      {
        query: 'query Teams { teams { nodes { a: id a: name @skip(if: true) } } }',
      },
    ],
    [
      'conflicting arguments on same response key returns GraphQL errors',
      {
        query:
          'query Teams { teams(first: 1) { nodes { id } } teams(first: 2) { nodes { name } } }',
      },
    ],
    [
      'unknown argument on mutation fails before writing',
      {
        query:
          'mutation IssueUpdate { issueUpdate(id: "iss_plat_1", input: { title: "bogus arg" }, bogus: 1) { success } }',
      },
    ],
    [
      'missing required argument on mutation returns GraphQL errors',
      {
        query: 'mutation IssueUpdate { issueUpdate(id: "iss_plat_1") { success } }',
      },
    ],
    [
      'duplicate argument on field returns GraphQL errors',
      {
        query: 'query Teams { teams(first: 1, first: 2) { nodes { id } } }',
      },
    ],
    [
      'null default on non-null variable returns GraphQL errors',
      {
        query: 'query Teams($first: Int! = null) { teams(first: $first) { nodes { id } } }',
      },
    ],
    [
      'nullable Boolean variable on @include(if:) returns GraphQL errors',
      {
        query: 'query Teams($flag: Boolean) { teams { nodes { id @include(if: $flag) } } }',
        variables: { flag: true },
      },
    ],
    [
      'invalid unselected operation body returns GraphQL errors',
      {
        query:
          'query Teams { teams(first: 1) { nodes { id } } } query Issue { issue(id: $missing) { noSuchField } }',
        operationName: 'Teams',
      },
    ],
    [
      'duplicate operation names in unselected operations return GraphQL errors',
      {
        query:
          'query Teams { teams { nodes { id } } } query Dup { teams { nodes { id } } } query Dup { teams { nodes { key } } }',
        operationName: 'Teams',
      },
    ],
    [
      'anonymous operation alongside named operation returns GraphQL errors',
      {
        query: 'query Teams { teams { nodes { id } } } { teams { nodes { key } } }',
        operationName: 'Teams',
      },
    ],
    [
      'non-executable SDL definition in document returns GraphQL errors',
      {
        query: 'type Foo { id: ID } query Teams { teams { nodes { id } } }',
        operationName: 'Teams',
      },
    ],
    [
      'unknown operation directive returns GraphQL errors',
      { query: 'query Teams @bogus { teams { nodes { id } } }' },
    ],
    [
      'repeated @skip directive on same field returns GraphQL errors',
      { query: 'query Teams { teams { nodes { id @skip(if: false) @skip(if: true) } } }' },
    ],
    [
      'non-Boolean variable on @include(if:) returns GraphQL errors',
      {
        query: 'query Teams($bad: String!) { teams { nodes { id @include(if: $bad) } } }',
        variables: { bad: 'yes' },
      },
    ],
    [
      'undefined variable reference returns GraphQL errors',
      { query: 'query Teams { teams(first: $missing) { nodes { id } } }' },
    ],
    [
      'missing required non-null variable returns GraphQL errors',
      { query: 'query Teams($first: Int!) { teams(first: $first) { nodes { id } } }' },
    ],
    [
      'deep fragment-only spread chain exceeds depth limit',
      { query: `${deepFrags} query Teams { teams(first: 1) { nodes { ...F0 } } }` },
    ],
    ['multiple operations without operationName returns GraphQL errors', { query: multiDoc }],
    [
      'invalid mutation selection fails before writing',
      {
        query:
          'mutation IssueCreate($input: IssueCreateInput!) { issueCreate(input: $input) { success nope } }',
        variables: { input: { teamId: 'team_plat', title: 'never created' } },
      },
    ],
  ]
  for (const [label, payload] of errorCases) {
    const res = await rawGraphql(at, payload)
    check(
      label,
      res.status === 400 && errorOf(res.body) !== '',
      `${String(res.status)} ${errorOf(res.body)}`,
    )
  }
  const afterBadMutation = await rawGraphql(at, {
    query:
      'query TeamIssues($teamId: String!) { team(id: $teamId) { issues { nodes { title } } } }',
    variables: { teamId: 'team_plat' },
  })
  const afterBadNodes = arr(obj(obj(data(afterBadMutation.body).team).issues).nodes)
  check(
    'invalid mutation selection wrote no issue',
    afterBadNodes.length >= 2 && afterBadNodes.every((n) => obj(n).title !== 'never created'),
  )
}

// Check the results against live Linear's filter semantics, then exercise
// each comparator the simulator exposes with a value no row can match.
async function filters(at: string): Promise<void> {
  const projectId = 'a14ae396-3c9a-4e9e-a916-cf57ee11825b'
  const issue = (number: number, more: Obj): Obj => ({
    teamId: 'team_fil',
    id: `iss_fil_${String(number)}`,
    identifier: `FIL-${String(number)}`,
    title: 'Filtered probe',
    ...more,
  })
  const loaded = await fetch(`${at}/_world/rows`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: SAM },
    body: JSON.stringify({
      teams: [{ id: 'team_fil', key: 'FIL', name: 'Filter Team' }],
      states: [
        { teamId: 'team_fil', id: 'fst_wait', name: 'Waiting', type: 'backlog' },
        { teamId: 'team_fil', id: 'fst_busy', name: 'Busy', type: 'started' },
      ],
      labels: [
        { teamId: 'team_fil', id: 'flb_report', name: 'Owner Report' },
        { teamId: 'team_fil', id: 'flb_bug', name: 'Bug' },
      ],
      members: [
        { teamId: 'team_fil', id: 'usr_fil_sam', name: 'Sam', email: SAM },
        { teamId: 'team_fil', id: 'usr_fil_kim', name: 'Kim', email: 'kim@strukto.ai' },
      ],
      projects: [{ teamId: 'team_fil', id: projectId, name: 'Filters' }],
      cycles: [{ teamId: 'team_fil', id: 'cyc_fil', number: 1 }],
      documents: [{ teamId: 'team_fil', id: 'doc_fil', title: 'Filters' }],
      issues: [
        issue(1, { stateId: 'fst_wait', projectId, assigneeId: 'usr_fil_kim' }),
        issue(2, { stateId: 'fst_busy', cycleId: 'cyc_fil', createdAt: '2026-03-01T00:00:00Z' }),
        issue(3, { stateId: 'fst_busy', assigneeId: 'usr_sam', updatedAt: '2026-03-01T00:00:00Z' }),
        // Its id is the key of another issue, in small letters.
        issue(4, { stateId: 'fst_busy', id: 'fil-1', teamId: 'team_plat', title: 'Shadow' }),
      ],
      issueLabels: [
        { issueId: 'iss_fil_1', labelId: 'flb_report' },
        { issueId: 'iss_fil_1', labelId: 'flb_bug' },
        { issueId: 'iss_fil_2', labelId: 'flb_bug' },
        // No label has this id.
        { issueId: 'iss_fil_3', labelId: 'flb_gone' },
      ],
    }),
  })
  eq('the filtered world loads', loaded.status, 200)
  const query = `query($filter: IssueFilter, $team: IssueFilter) {
    root: issues(filter: $filter) { nodes { identifier } }
    team(id: "team_fil") { issues(filter: $team) { nodes { identifier } } }
    searchIssues(term: "probe", filter: $filter) { nodes { identifier } }
  }`
  const find = async (asked: Obj): Promise<JsonValue> => {
    const filter = { ...asked, team: { id: { eq: 'team_fil' }, ...obj(asked.team) } }
    const reply = await rawGraphql(at, { query, variables: { filter, team: asked } })
    const { root, team, searchIssues } = data(reply.body)
    const found = [root, obj(team).issues, searchIssues].map((page) =>
      nodesOf(page, reply)
        .map((node) => String(obj(node).identifier).replace('FIL-', ''))
        .join(' '),
    )
    return new Set(found).size === 1 ? (found[0] ?? null) : found
  }
  const cases: [Obj, string][] = [
    [{}, '1 2 3'],
    [{ labels: { some: { name: { eq: 'Owner Report' } } } }, '1'],
    [{ labels: { name: { eq: 'Owner Report' } } }, '1'],
    [{ labels: { name: { eq: 'owner report' } } }, ''],
    [{ labels: { name: { eqIgnoreCase: 'owner report' } } }, '1'],
    [{ labels: { name: { in: ['Owner Report', 'Bug'] } } }, '1 2'],
    [{ labels: { name: { in: [] } } }, ''],
    [{ labels: { some: { id: { eq: 'flb_bug' } } } }, '1 2'],
    [{ labels: { id: { eq: 'flb_gone' } } }, ''],
    // One label must be all that a filter says of it.
    [{ labels: { some: { id: { eq: 'flb_report' }, name: { eq: 'Bug' } } } }, ''],
    [{ labels: { id: { eq: 'flb_report' }, name: { eq: 'Bug' } } }, ''],
    [{ labels: { id: { eq: 'flb_bug' }, name: { eq: 'Bug' } } }, '1 2'],
    [
      {
        labels: {
          and: [{ some: { name: { eq: 'Bug' } } }],
          some: { name: { eq: 'Owner Report' } },
        },
      },
      '1',
    ],
    [
      { labels: { and: [{ name: { eq: 'Bug' } }, { and: [{ name: { eq: 'Owner Report' } }] }] } },
      '1',
    ],
    [{ labels: { some: { name: { eq: 'Bug' } }, id: { eq: 'flb_report' } } }, '1 2'],
    [{ labels: { and: [{ name: { eq: 'Bug' } }], name: { eq: 'Owner Report' } } }, '1 2'],
    [{ labels: { and: [], name: { eq: 'Bug' } } }, '1 2 3'],
    [{ labels: { some: null, name: { eq: 'Owner Report' } } }, '1'],
    [{ labels: { name: { in: null } } }, '1 2'],
    [{ labels: { name: { eqIgnoreCase: null } } }, '1 2'],
    // Filters that say nothing keep an issue with no label.
    [{ labels: null }, '1 2 3'],
    [{ labels: { some: {} } }, '1 2 3'],
    [{ labels: { name: {} } }, '1 2 3'],
    [{ labels: { name: { eq: null } } }, ''],
    [{ state: { type: { eq: 'started' } } }, '2 3'],
    [{ state: { type: { eq: 'Started' } } }, ''],
    [{ state: { type: { in: ['backlog'] } } }, '1'],
    [{ state: { id: { eq: 'fst_wait' } } }, '1'],
    [{ team: { key: { eq: 'fil' } } }, ''],
    [{ team: { key: { eqIgnoreCase: 'fil' } } }, '1 2 3'],
    [{ team: { name: { in: ['Filter Team'] } } }, '1 2 3'],
    [{ team: { or: [{ key: { eq: 'PLAT' } }, { name: { eq: 'Filter Team' } }] } }, '1 2 3'],
    [{ team: { key: { eq: 'FIL' }, or: [{ key: { eq: 'PLAT' } }] } }, ''],
    [{ team: { or: [] } }, '1 2 3'],
    [{ team: { or: [{}, { name: null }] } }, '1 2 3'],
    [{ team: { or: [{}, { key: { eq: 'PLAT' } }] } }, ''],
    [{ project: { id: { eq: projectId } } }, '1'],
    [{ project: { id: { in: [projectId.toUpperCase()] } } }, '1'],
    [{ cycle: { id: { eq: 'cyc_fil' } } }, '2'],
    [{ number: { eq: 3 } }, '3'],
    [{ assignee: { null: true } }, '2'],
    [{ assignee: { null: false } }, '1 3'],
    [{ assignee: { null: true, isMe: { eq: true } } }, '2'],
    [{ assignee: { null: true, id: { eq: 'usr_sam' } } }, '2'],
    [{ assignee: { null: false, isMe: { eq: false } } }, '1'],
    [{ number: { eq: null } }, ''],
    [{ createdAt: { gte: null } }, ''],
    [{ createdAt: { gte: '-P1Y' } }, '2'],
    [{ updatedAt: { gte: 'P1Y' } }, ''],
    [{ assignee: { id: { in: ['usr_fil_kim'] } } }, '1'],
    [{ assignee: { isMe: { eq: true } } }, '3'],
    // An issue nobody has is not someone else's.
    [{ assignee: { isMe: { eq: false } } }, '1'],
    [{ createdAt: { gte: '2026-02-01T00:00:00Z' } }, '2'],
    [{ updatedAt: { gte: '2026-02-01T00:00:00Z' } }, '3'],
    // The same instant, in another zone.
    [{ updatedAt: { gte: '2026-03-01T01:00:00+01:00' } }, '3'],
    [{ number: { eq: 3 }, project: { id: { eq: projectId } } }, ''],
  ]
  for (const [filter, want] of cases) {
    eq(
      `issues, team issues and search agree on ${JSON.stringify(filter)}`,
      await find(filter),
      want,
    )
  }

  const nothing: Record<string, JsonValue> = {
    ID: 'nothing',
    String: 'nothing',
    Float: 987654321,
  }
  // One filter for each comparison a type takes, that no row can satisfy, or that asks a flag.
  const unmatched = (type: GraphQLInputType, flag: boolean, seen: string[] = []): JsonValue[] => {
    const named = getNamedType(type)
    if (!isInputObjectType(named)) {
      if (named.name === 'Boolean') return [flag]
      const value = seen.at(-1) === 'DateComparator' ? '2999-01-01' : nothing[named.name]
      if (value === undefined) throw new Error(`no value for a filter's ${named.name}`)
      return [value]
    }
    // A type that holds itself, as `or` and `and` do, is walked once more.
    if (seen.filter((name) => name === named.name).length > 1) return []
    return Object.values(named.getFields()).flatMap((one) =>
      unmatched(one.type, flag, [...seen, named.name]).map((value) => ({ [one.name]: value })),
    )
  }
  const lists = {
    issues: 'issues(filter: $filter) { nodes { id } }',
    searchIssues: 'searchIssues(term: "probe", filter: $filter) { nodes { id } }',
    teams: 'teams(filter: $filter) { nodes { id } }',
    documents: 'documents(filter: $filter) { nodes { id } }',
    users: 'users(filter: $filter) { nodes { id } }',
  }
  for (const [name, selection] of Object.entries(lists)) {
    const taken = SCHEMA.getQueryType()
      ?.getFields()
      [name]?.args.find((arg) => arg.name === 'filter')
    if (taken === undefined) throw new Error(`${name} takes no filter`)
    const asked = `query($filter: ${String(taken.type)}) { list: ${selection} }`
    const count = async (filter: JsonValue): Promise<number> => {
      const reply = await rawGraphql(at, { query: asked, variables: { filter } })
      return nodesOf(data(reply.body).list, reply).length
    }
    const unread: JsonValue[] = []
    const all = unmatched(taken.type, true)
    const others = unmatched(taken.type, false)
    const rows = await count({})
    for (const [i, filter] of all.entries()) {
      const other = others[i] ?? null
      const found = await count(filter)
      // No row is both one thing and the other.
      const isFlag = JSON.stringify(filter) !== JSON.stringify(other)
      if (found > 0 && (!isFlag || found + (await count(other)) > rows)) unread.push(filter)
    }
    eq(`${name} reads every filter it takes`, unread, [])
    check(`${name} has rows and filters to try`, rows > 0 && all.length > 0)
  }

  const documents = await rawGraphql(at, {
    query: `{ documents(filter: {team:{or:[{name:{eq:"Filter Team"}},{key:{in:["NONE"]}}]}}) {
      nodes { id }
    } }`,
  })
  eq('documents match the team filter', nodesOf(data(documents.body).documents, documents), [
    { id: 'doc_fil' },
  ])

  // A label list may hold what is no id, and the filter reads the labels the issue shows.
  const made = await rawGraphql(at, {
    query: `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { issue { id } } }`,
    variables: { input: { teamId: 'team_fil', title: 'Mixed', labelIds: ['flb_bug', 5] } },
  })
  const { id: mixed } = obj(obj(data(made.body).issueCreate).issue)
  const shown = await rawGraphql(at, {
    query: `query($filter: IssueFilter) {
      issues(filter: $filter) { nodes { id labels { nodes { id } } } }
    }`,
    variables: { filter: { createdAt: { gte: '2026-04-01' }, labels: { id: { eq: 'flb_bug' } } } },
  })
  const seen = nodesOf(data(shown.body).issues, shown).map(obj)
  eq(
    'a filter finds an issue by each label it shows',
    seen.find((one) => one.id === mixed),
    { id: mixed ?? null, labels: { nodes: [{ id: 'flb_bug' }] } },
  )
  const relabel = async (labelIds: JsonValue): Promise<void> => {
    const { status } = await rawGraphql(at, {
      query: `mutation($id: String!, $input: IssueUpdateInput!) {
        issueUpdate(id: $id, input: $input) { success }
      }`,
      variables: { id: mixed ?? null, input: { labelIds } },
    })
    eq('the labels are replaced', status, 200)
  }
  await relabel([[5]])
  const others = await rawGraphql(at, {
    query: '{ issues(filter: { team: { key: { eq: "PLAT" } } }) { nodes { id } } }',
  })
  eq('a list no label can be read from stops only a filter by label', others.status, 200)
  await relabel([])

  // Live Linear reads an issue's key in any case.
  const cased = await rawGraphql(at, {
    query: `{ a: issue(id: "fil-2") { identifier } b: issue(id: "FIL-2") { identifier }
      c: issue(id: "fil-1") { identifier } }`,
  })
  eq('an issue key is read in any case, after an id', data(cased.body), {
    a: { identifier: 'FIL-2' },
    b: { identifier: 'FIL-2' },
    c: { identifier: 'FIL-4' },
  })
  const changed = await ask(at, 'IssueUpdate', { id: 'fIl-2', input: { title: 'Updated' } })
  const added = await ask(at, 'CommentCreate', { input: { issueId: 'fil-2', body: 'Reply' } })
  eq(
    'updates and comments resolve a mixed-case key to the same issue',
    [
      obj(obj(data(changed).issueUpdate).issue).id ?? null,
      obj(obj(obj(data(added).commentCreate).comment).issue).id ?? null,
    ],
    ['iss_fil_2', 'iss_fil_2'],
  )
  const inline = '{ issues(filter: { team: { key: { eq: "NONE" } } }) { nodes { id } } }'
  for (const variables of [[], [1], 0, false, '[]', '']) {
    const bad = await rawGraphql(at, { query: inline, variables })
    eq('invalid variables are refused before resolving filters', bad.status, 400)
  }
  for (const variables of [null, {}, '{}']) {
    const listed = await rawGraphql(at, { query: inline, variables })
    eq('empty variables leave an inline filter', data(listed.body), { issues: { nodes: [] } })
  }
  const search =
    'query($filter: IssueFilter){ searchIssues(term:"probe",filter:$filter){nodes{id}} }'
  for (const eqNumber of [-1, 0, 1.5, 2147483648]) {
    const bad = await rawGraphql(at, {
      query: search,
      variables: { filter: { number: { eq: eqNumber } } },
    })
    eq(
      'invalid issue numbers fail even in search',
      [bad.status, errorOf(bad.body), bad.body.data === null],
      [200, 'Argument Validation Error', true],
    )
  }
  const badMe = await rawGraphql(at, {
    query: search,
    variables: { filter: { assignee: { isMe: true } } },
  })
  eq('isMe takes a BooleanComparator', badMe.status, 400)
  const badDate = await rawGraphql(at, {
    query: search,
    variables: { filter: { createdAt: { gte: 'invalid' } } },
  })
  eq('an invalid date is refused', badDate.status, 400)
  const id = String(mixed)
  const byUuid = await rawGraphql(at, {
    query: 'query($id:String!){ issue(id:$id){id} }',
    variables: { id: id.toUpperCase() },
  })
  eq('a UUID lookup ignores letter case', data(byUuid.body), { issue: { id } })
}

function indexes(): void {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(readFileSync(config.schema, 'utf8'))
    const plan = (sql: string): string =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>)
        .map((r) => r.detail)
        .join(' | ')
    const byTeam = plan('SELECT id FROM Issue WHERE tenant = ? AND teamId = ? ORDER BY seq ASC')
    check(
      'Issue team listing uses Issue_tenant_teamId_seq_idx without temp sort',
      byTeam.includes('Issue_tenant_teamId_seq_idx') && !byTeam.includes('TEMP B-TREE'),
      byTeam,
    )
    const byTenant = plan('SELECT id FROM Issue WHERE tenant = ? ORDER BY seq ASC')
    check(
      'Issue tenant scan uses Issue_tenant_seq_idx without temp sort',
      byTenant.includes('Issue_tenant_seq_idx') && !byTenant.includes('TEMP B-TREE'),
      byTenant,
    )
    const maxSeq = plan('SELECT MAX(seq) AS n FROM Issue WHERE tenant = ?')
    check(
      'Issue MAX(seq) uses Issue_tenant_seq_idx',
      maxSeq.includes('Issue_tenant_seq_idx'),
      maxSeq,
    )
  } finally {
    db.close()
  }
}

const sim = await simOf(serving('linear'))
try {
  await replies(sim.endpoint)
  await history(sim.endpoint)
  await projection(sim.endpoint)
  await lifecycle(sim.endpoint)
  await started(sim.endpoint)
  await filters(sim.endpoint)
  indexes()
  passed('linear')
} finally {
  sim.child.kill()
}
