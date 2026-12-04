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

import { beforeAll, expect, it } from 'vitest'
import { context } from '../../../../../tests/workspace/fixtures/context.ts'
import { serve } from '../../../../../tests/fixtures/kit_fake.ts'
import type { HubSpotAccessor } from '../../../../accessor/hubspot.ts'
import type { Row } from '../../../../core/hubspot/client.ts'
import type { FlagValue } from '../../../spec/types.ts'
import { HUBSPOT } from './index.ts'
import { tableText } from './render.ts'
import { digestOf } from './writes.ts'
import '../../../../clis/hubspot.ts'

const DEC = new TextDecoder()
const ENC = new TextEncoder()
let account: HubSpotAccessor

beforeAll(async () => {
  account = HUBSPOT.accessor({
    token: 'pat-integ',
    baseUrl: await serve('hubspot'),
  }) as HubSpotAccessor
})

async function run(
  leaf: string,
  flags: Record<string, FlagValue> = {},
  texts: string[] = [],
  piped?: string,
): Promise<string> {
  let spec = HUBSPOT.spec
  for (const word of leaf.split(' ')) {
    const next = spec.subcommands.find((s) => s.name === word)
    if (next === undefined) throw new Error(`no hubspot leaf ${leaf}`)
    spec = next
  }
  const stdin = piped === undefined ? null : ENC.encode(piped)
  const ctx = context({ flags, spec, stdin })
  const result = await HUBSPOT.handlers[leaf]?.fn?.(account, [], texts, ctx)
  if (!result) throw new Error('expected a result tuple')
  const [out, io] = result
  return DEC.decode((out ?? io.stderr) as Uint8Array)
}

const contacts = { type: 'contacts' }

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
  ['associations create', undefined, {}, '--from and --to'],
])('%s refuses a line that names nothing (%j)', async (leaf, piped, flags, said) => {
  await expect(run(leaf, { type: 'notes', ...flags }, [], piped)).rejects.toThrow(said)
})

it('lays a table out with a column per field', () => {
  expect(tableText([{ id: '1', properties: { name: 'Ana', x: null } }, { id: '20' }])).toBe(
    'id  name\n--  ----\n1   Ana\n20',
  )
})
