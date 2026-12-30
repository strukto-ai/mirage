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

import { beforeAll, expect, it, vi } from 'vitest'
import { context } from '../../../../../tests/workspace/fixtures/context.ts'
import { Run, serve } from '../../../../../tests/fixtures/simworld_server.ts'
import type { HubSpotClient } from '../../../../core/hubspot/client.ts'
import { OBJECT_TYPES } from '../../../../core/hubspot/constants.ts'
import type { Row } from '../../../../core/hubspot/transport.ts'
import type { IOResult } from '../../../../io/types.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import type { FlagValue } from '../../../spec/types.ts'
import { HUBSPOT } from './index.ts'
import { tableText } from './render.ts'
import { digestOf } from './writes.ts'
import '../../../../clis/hubspot.ts'

const DEC = new TextDecoder()
const ENC = new TextEncoder()
let origin = ''
let account: HubSpotClient

beforeAll(async () => {
  origin = await serve('hubspot')
  account = HUBSPOT.client({ token: 'pat-integ', baseUrl: origin }) as HubSpotClient
})

// The fake's account in a run of its own, and the run that answers its next
// requests as a test says.
async function faulted(): Promise<[HubSpotClient, Run]> {
  const fake = new Run(origin, { Authorization: 'Bearer pat-integ' })
  await fake.call('POST', '/reset', { json: {} })
  const on = HUBSPOT.client({ token: 'pat-integ', baseUrl: fake.url }) as HubSpotClient
  return [on, fake]
}

// A leaf's rows and how it ended, for a line that prints and fails at once.
async function ran(leaf: string, piped: string, on: HubSpotClient): Promise<[Row[], IOResult]> {
  const spec = leaf
    .split(' ')
    .reduce((at, word) => at.subcommands.find((s) => s.name === word) ?? at, HUBSPOT.spec)
  const ctx = context({ flags: { type: 'notes' }, spec, stdin: ENC.encode(piped) })
  const result = await HUBSPOT.handlers[leaf]?.fn?.(on, [], [], ctx)
  if (!result) throw new Error('expected a result tuple')
  const lines = DEC.decode(result[0] as Uint8Array)
    .trimEnd()
    .split('\n')
  return [lines.map((line) => JSON.parse(line) as Row), result[1]]
}

const SEARCH = '/crm/v3/objects/:kind/search'
const BATCH = '/crm/v3/objects/:kind/batch/create'
const LINK = '/crm/v4/objects/:kind/:id/associations/default/:to/:toId'
const NOTE = '{"properties":{"hs_note_body":"x"}}\n'

function created(count: number): { status: string; results: Record<string, string>[] } {
  const results = Array.from({ length: count }, (_, n) => ({
    id: String(900 + n),
    objectWriteTraceId: String(n),
  }))
  return { status: 'COMPLETE', results }
}

function failed(io: IOResult): [number, boolean] {
  return [io.exitCode, (io.stderr as Uint8Array).length > 0]
}

async function run(
  leaf: string,
  flags: Record<string, FlagValue> = {},
  texts: string[] = [],
  piped?: string,
  on: HubSpotClient = account,
): Promise<string> {
  let spec = HUBSPOT.spec
  for (const word of leaf.split(' ')) {
    const next = spec.subcommands.find((s) => s.name === word)
    if (next === undefined) throw new Error(`no hubspot leaf ${leaf}`)
    spec = next
  }
  const stdin = piped === undefined ? null : ENC.encode(piped)
  const ctx = context({ flags, spec, stdin })
  const result = await HUBSPOT.handlers[leaf]?.fn?.(on, [], texts, ctx)
  if (!result) throw new Error('expected a result tuple')
  const [out, io] = result
  return DEC.decode((out ?? io.stderr) as Uint8Array)
}

const contacts = { type: 'contacts' }

it('refuses invalid arguments before reaching the account', async () => {
  const [, fake] = await faulted()
  const ws = new Workspace({})
  try {
    ws.registerCli('crm', HUBSPOT, { token: 'pat-integ', baseUrl: fake.url })
    await fake.recordRequests()
    for (const line of [
      'objects create --type contacts --property name=Test stray',
      'associations create --from contacts:1 --to deals:2 stray',
      'objects update --type contacts 101 102 --property firstname=Test',
      'objects list --type contacts stray',
      'objects create --type notes --type contacts --property firstname=X',
    ]) {
      const result = await ws.shell(`crm ${line}`)
      expect(result.exitCode).toBe(2)
      expect(result.stdoutText).toBe('')
      expect(result.stderrText).toContain('Usage: crm ')
    }
    expect(await fake.requests()).toEqual([])
    const result = await ws.shell(
      'crm objects create --type contacts --property firstname=Pat --property lastname=Jones',
    )
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdoutText)).toMatchObject({
      data: { properties: { firstname: 'Pat', lastname: 'Jones' } },
    })
    expect(await fake.requests()).not.toEqual([])
  } finally {
    await ws.close()
    await fake.close()
  }
})

it('searches, counts and reads records', async () => {
  const asked = { ...contacts, filter: ['lastname~valdez AND phone'], properties: 'phone' }
  expect(await run('objects search', { ...asked, after: '0', sort_dir: 'asc' })).toContain(
    '555-0101',
  )
  expect(await run('objects count', { ...contacts, filter: ['email=x'] })).toContain('"total":0')
  expect(await run('objects list', { ...contacts, limit: 1, after: '102' })).toContain('"id":"102"')
  expect(await run('objects get', contacts, [], '{"id":"101"}\n102\n')).toContain('"id":"102"')
  expect(await run('objects get', contacts, ['9'])).toBe('')
  await expect(run('objects get', contacts)).rejects.toThrow('record ID is required')
  await expect(run('objects get', contacts, [], '{}')).rejects.toThrow('has no id')
  await expect(run('objects get', contacts, [], '{x')).rejects.toThrow('has no id')
  await expect(run('objects search', { ...contacts, filter: ['a b'] })).rejects.toThrow('invalid')
  expect(await run('objects search', { type: 'notes', limit: 1 })).toContain('"hs_createdate"')
})

it('sorts a search by the creation date its type has', async () => {
  const [on, fake] = await faulted()
  const kinds = Object.keys(OBJECT_TYPES)
  await fake.answerNext('POST', SEARCH, 200, { total: 0, results: [] }, kinds.length)
  await fake.recordRequests()
  for (const type of kinds) await run('objects search', { type }, [], undefined, on)
  const sent = (await fake.bodies('POST', SEARCH)) as { sorts: { propertyName: string }[] }[]
  expect(sent.map((body, n) => [kinds[n], body.sorts[0]?.propertyName])).toEqual([
    ['contacts', 'createdate'],
    ['companies', 'createdate'],
    ['deals', 'createdate'],
    ['tickets', 'createdate'],
    ['products', 'createdate'],
    ['line_items', 'createdate'],
    ['quotes', 'hs_createdate'],
    ['notes', 'hs_createdate'],
    ['meetings', 'hs_createdate'],
    ['calls', 'hs_createdate'],
    ['emails', 'hs_createdate'],
    ['tasks', 'hs_createdate'],
  ])
  await fake.close()
})

it('prints a page as a table or as one document', async () => {
  const two = { ...contacts, properties: 'email', limit: 2 }
  const [head, rule, first] = (await run('objects list', { ...two, format: 'table' })).split('\n')
  expect(head?.split(/ +/)).toContain('email')
  expect(rule).toMatch(/^[- ]+$/)
  expect(first).toMatch(/^101 /)
  expect(await run('objects list', { type: 'meetings', format: 'table' })).toBe('')
  const page = JSON.parse(await run('objects list', { ...two, format: 'json' })) as {
    data: Row[]
    meta: { next: string | null }
  }
  expect([page.data.length, page.meta.next]).toEqual([2, '103'])
})

it('describes the account', async () => {
  const deals = { type: 'deals' }
  expect(await run('objects types')).toContain('"name":"contacts"')
  expect(await run('properties list', deals)).toContain('"name":"dealname"')
  expect(await run('properties get', contacts, ['email'])).toContain('"name":"email"')
  expect(await run('properties options-list', contacts, ['lifecyclestage'])).toContain('"lead"')
  expect(await run('pipelines list', deals)).toContain('"label":"Leasing"')
  expect(await run('pipelines get', deals, ['default'])).toContain('"label":"Leasing"')
  expect(await run('pipelines stages', { ...deals, pipeline: 'default' })).toContain('"Signed"')
  expect(await run('owners list', { format: 'json' })).toContain('"next": null')
  await expect(run('properties get', contacts)).rejects.toThrow('expected one property name')
})

it('reads the links and activities of a record', async () => {
  expect(await run('associations list', { from: 'contacts:102', to: 'deals' })).toContain('"302"')
  await expect(run('associations list', { from: '1', to: 'deals' })).rejects.toThrow('look like')
  const page = await run('activities list', { contact: '101' })
  expect(page.indexOf('"type":"CALL"')).toBeLessThan(page.indexOf('"id":"501"'))
  expect(await run('activities list', { ...contacts, record: '102' })).toBe('')
  const calls = await run('activities list', { contact: '101', activity_type: 'CALL' })
  expect(
    calls
      .trimEnd()
      .split('\n')
      .map((line) => (JSON.parse(line) as Row).type),
  ).toEqual(['CALL'])
  expect(await run('associations list', { from: 'contacts:101', to: 'companies' })).toContain(
    '"labels":["Primary"]',
  )
  await expect(run('activities list')).rejects.toThrow('pass one of --contact')
})

it('updates a record only after its preview', async () => {
  const note = JSON.parse(
    await run('objects create', { type: 'notes', property: ['hs_note_body=a'] }),
  ) as Row
  const id = note.id as string
  const change = { type: 'notes', property: ['hs_note_body=b'] }
  expect(await run('objects update', change, [id])).toContain('digest_required')
  const plan = JSON.parse(await run('objects update', { ...change, dry_run: true }, [id])) as Row
  const sent = { ...change, digest: plan.digest as string }
  expect(await run('objects update', { ...sent, confirm: '1' }, [id])).toContain('confirm_mismatch')
  expect(await run('objects update', { ...sent, confirm: id }, [id])).toContain(
    '"hs_note_body":"b"',
  )
  expect(await run('objects update', { ...sent, digest: 'x' }, [id])).toContain('digest_expired')
  const piped = `{"id":"${id}"}\n{"id":"9"}\n`
  const both = JSON.parse(
    await run('objects update', { ...change, dry_run: true }, [], piped),
  ) as Row
  const all = { ...change, digest: both.digest as string, confirm: '2' }
  expect(await run('objects update', all, [], piped)).toContain('Could not get some NOTE objects')
})

it('marks the commands that change records as writers', () => {
  const writers = Object.entries(HUBSPOT.handlers).filter(([, handler]) => handler.write)
  expect(writers.map(([leaf]) => leaf)).toEqual([
    'objects create',
    'objects update',
    'associations create',
  ])
})

it('previews more than a batch as bulk data', async () => {
  const piped = Array.from({ length: 101 }, () => '{"properties":{"hs_note_body":"x"}}').join('\n')
  const plan = JSON.parse(
    await run('objects create', { type: 'notes', dry_run: true }, [], piped),
  ) as Row
  expect([plan.mutation_kind, plan.impact]).toMatchObject(['BulkData', { records_affected: 101 }])
})

it('propagates a dropped connection on the first record or link', async () => {
  const [on, fake] = await faulted()
  try {
    await fake.answerNext('POST', BATCH, null)
    const note = { type: 'notes', property: ['hs_note_body=a'] }
    await expect(run('objects create', note, [], undefined, on)).rejects.not.toThrow('HubSpot')
    await fake.answerNext('PUT', LINK, null)
    const link = { from: 'contacts:101', to: 'deals:301' }
    await expect(run('associations create', link, [], undefined, on)).rejects.not.toThrow('HubSpot')
  } finally {
    await fake.close()
  }
})

it('keeps a digest no longer than its preview says', async () => {
  // Refused for its --confirm, the digest itself still stood.
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(3_000_000)
    const note = JSON.parse(
      await run('objects create', { type: 'notes', property: ['hs_note_body=a'] }),
    ) as Row
    const id = note.id as string
    const change = { type: 'notes', property: ['hs_note_body=b'] }
    const plan = JSON.parse(await run('objects update', { ...change, dry_run: true }, [id])) as Row
    const sent = { ...change, digest: plan.digest as string, confirm: 'x' }
    vi.setSystemTime(3_299_000)
    expect(await run('objects update', sent, [id])).toContain('confirm_mismatch')
    vi.setSystemTime(3_300_000)
    expect(await run('objects update', sent, [id])).toContain('digest_expired')
    expect(plan.expires_in_seconds).toBe(300)
  } finally {
    vi.useRealTimers()
  }
})

it('gives every record its row when a later batch gets no answer', async () => {
  // The first hundred are written, the connection drops on the second
  // hundred, and the last record is never sent.
  const [on, fake] = await faulted()
  await fake.answerNext('POST', BATCH, 201, created(100))
  await fake.answerNext('POST', BATCH, null)
  const [rows, io] = await ran('objects create', NOTE.repeat(201), on)
  expect(rows.map((row) => row.ok)).toEqual(Array.from({ length: 201 }, (_, n) => n < 100))
  const said = rows.slice(100).map((row) => (row.error as { message: string }).message)
  expect(said.slice(0, 100).every((text) => text.startsWith('no answer, so'))).toBe(true)
  expect(said[100]).toBe('not sent')
  expect(failed(io)).toEqual([1, true])
  await fake.close()
})

it('reports more unsent records than one call takes arguments', async () => {
  const [on, fake] = await faulted()
  await fake.answerNext('POST', BATCH, 201, created(100))
  await fake.answerNext('POST', BATCH, null)
  const [rows, io] = await ran('objects create', NOTE.repeat(130_200), on)
  expect([rows.length, rows.at(-1)?.error]).toEqual([
    130_200,
    { status: null, message: 'not sent' },
  ])
  expect(failed(io)).toEqual([1, true])
  await fake.close()
})

it('throws for a write that gets no answer at all', async () => {
  const [on, fake] = await faulted()
  await fake.answerNext('POST', BATCH, null)
  await expect(ran('objects create', NOTE, on)).rejects.toThrow()
  await fake.close()
})

it('shows the links made when a later one gets no answer', async () => {
  const [on, fake] = await faulted()
  const second = '/crm/v4/objects/contacts/102/associations/default/deals/302'
  await fake.answerNext('PUT', LINK, null, undefined, 1, second)
  const piped = [1, 2, 3]
    .map((n) => `{"from":"contacts:10${String(n)}","to":"deals:30${String(n)}"}\n`)
    .join('')
  const [rows, io] = await ran('associations create', piped, on)
  expect(rows.map((row) => [row.id, row.ok])).toEqual([
    ['301', true],
    ['302', false],
    ['303', false],
  ])
  expect((rows[1]?.error as { message: string }).message).toMatch(/^no answer, so/)
  expect(rows[2]?.error).toEqual({ status: null, message: 'not sent' })
  expect(failed(io)).toEqual([1, true])
  await fake.close()
})

it('gives an error that names no record to each unanswered one', async () => {
  const [on, fake] = await faulted()
  const refused = { status: 'error', category: 'RATE_LIMITS', message: 'slow' }
  await fake.answerNext('POST', BATCH, 207, { ...created(1), errors: [refused], numErrors: 1 })
  const [rows, io] = await ran('objects create', NOTE.repeat(2), on)
  expect(rows.map((row) => row.ok)).toEqual([true, false])
  expect([rows[1]?.error, io.exitCode]).toEqual([{ status: 207, message: 'slow' }, 1])
  await fake.close()
})

it('makes a digest for one account', async () => {
  const of = (portal: string): Promise<string> =>
    digestOf(portal, 'objects update --type notes', [{ id: '1' }], 7)
  expect(await of('1')).toBe(await of('1'))
  expect(await of('1')).not.toBe(await of('2'))
})

it('creates and links records, reporting each one', async () => {
  const notes = { type: 'notes' }
  expect(await run('objects create', { ...notes, property: ['a=b'], dry_run: true })).toContain(
    '"reversible":true',
  )
  expect(await run('objects create', { ...notes, property: ['nope=1'] })).toContain(
    'PROPERTY_DOESNT_EXIST',
  )
  const piped = ['0', '1', '2'].map((n) => `{"properties":{"hs_note_body":"${n}"}}`).join('\n')
  const lines = (await run('objects create', notes, [], piped)).trimEnd().split('\n')
  const made = lines.map((line) => (JSON.parse(line) as { data: { properties: Row } }).data)
  expect(made.map((row) => row.properties.hs_note_body)).toEqual(['0', '1', '2'])
  expect(await run('associations create', { from: 'contacts:103', to: 'deals:302' })).toContain(
    '"ok":true',
  )
  const links = '{"from":"contacts:101","to":"deals:9"}'
  expect(await run('associations create', {}, [], links)).toContain('"status":400')
})

it('reports a refused batch for every record', async () => {
  const change = { ...contacts, property: ['nope=1'] }
  const piped = '{"id":"101"}\n{"id":"102"}'
  const plan = JSON.parse(
    await run('objects update', { ...change, dry_run: true }, [], piped),
  ) as Row
  const sent = { ...change, digest: plan.digest as string, confirm: '2' }
  const lines = (await run('objects update', sent, [], piped)).trimEnd().split('\n')
  expect(lines.map((line) => line.includes('"status":400'))).toEqual([true, true])
})

it.each([
  ['objects create', undefined, {}, '--property or records'],
  ['objects create', undefined, { property: ['a'] }, 'must look like'],
  ['objects create', 'x', {}, 'not valid JSON'],
  ['objects create', '1', {}, 'not a JSON object'],
  ['objects update', undefined, {}, 'a record ID or records'],
  ['objects update', '{}', {}, 'needs an id'],
  ['objects update', '{"id":"1"}', {}, '--property or properties'],
  ['objects update', '{"id":"1","properties":"ab"}', {}, 'JSON object'],
  ['objects create', '{"properties":[1]}', {}, 'JSON object'],
  ['objects create', '{"properties":null}', {}, 'JSON object'],
  ['objects update', '{"id":"1","properties":null}', { property: ['a=b'] }, 'JSON object'],
  ['associations create', undefined, {}, '--from and --to'],
  ['associations create', '{"from":"contacts:101"}', {}, 'needs a to'],
  ['associations create', '{"to":9,"from":3}', {}, 'needs a from'],
])('%s refuses a line that names nothing (%j)', async (leaf, piped, flags, said) => {
  await expect(run(leaf, { type: 'notes', ...flags }, [], piped)).rejects.toThrow(said)
})

it('refuses an update of one record that changes nothing', async () => {
  await expect(run('objects update', { ...contacts, dry_run: true }, ['101'])).rejects.toThrow(
    '--property or properties',
  )
})

it('spells a line break out in a table cell', () => {
  const note = { id: '1', properties: { body: 'one\r\ntwo\nthree' } }
  expect(tableText([note]).split('\n')[2]).toBe('1   one\\ntwo\\nthree')
})

it('lays a table out with a column per field', () => {
  expect(tableText([{ id: '1', properties: { name: 'Ana', x: null } }, { id: '20' }])).toBe(
    'id  name\n--  ----\n1   Ana\n20',
  )
})
