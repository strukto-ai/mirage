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

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadFixture, writeFixture } from '../../engine/fixture.ts'
import type { JsonValue } from '../../engine/types.ts'
import { fixtures } from '../../paths.ts'
import { TOKEN } from './config.ts'
import { check, eq, passed, serving, simOf } from '../../testkit.ts'

type Obj = Record<string, JsonValue>

// Records the real HubSpot was asked about, value for value, for the checks on
// numbers, codes and phones.
const PROBED: [string, string, Record<string, string>][] = [
  [
    'contacts',
    '104',
    { lastname: 'Uvalde', phone: '+1 (512) 555-0147', company: 'Lot 18Q Holdings 2026' },
  ],
  ['contacts', '105', { lastname: 'Wetherill', phone: '5125550111', company: 'Depot Works' }],
  [
    'contacts',
    '106',
    {
      lastname: 'Yarborough',
      phone: '+44 20 7946 0958',
      fax: '555-0100 ext 42',
      company: 'Order #K-1047 / 2026-07 Depot',
    },
  ],
  [
    'contacts',
    '107',
    {
      lastname: 'Vantongeren',
      phone: '512-555-0188 x204',
      mobilephone: '737.555.0123',
      fax: '512-555-0155',
    },
  ],
  ['contacts', '108', { lastname: 'Elm', phone: '0512 555 0147' }],
  [
    'contacts',
    '109',
    { lastname: 'Quillfeather', phone: '555-0142', mobilephone: 'call 512 555 0133 late' },
  ],
  ['contacts', '110', { lastname: 'Alder', phone: '1-512-555-0147' }],
  ['contacts', '111', { lastname: 'Birch', phone: '+353 1 234 5678' }],
  ['contacts', '112', { lastname: 'Cedar', phone: '+7 495 123-45-67' }],
  ['companies', '202', { name: 'Zzprobe 2026 Fund 18Q', phone: '+1 512-555-0166' }],
  [
    'tickets',
    '451',
    {
      subject: 'Zzprobe Crossing 2026-07 lot 18Q',
      content: 'Amount due $1,250.00 by 12/31 for PO 00417.',
      hs_pipeline: '0',
      hs_pipeline_stage: '1',
    },
  ],
  [
    'calls',
    '602',
    {
      hs_call_title: 'Zzprobe markup call',
      hs_call_body:
        '<p>Rang <em>Rosa</em> via <a href="https://example.com/thistle">portal</a></p>',
      hs_timestamp: '2026-12-10T12:00:00.000Z',
    },
  ],
  [
    'meetings',
    '701',
    {
      hs_meeting_title: 'Zzprobe walkthrough',
      hs_meeting_body: 'Agenda covers the Marigold budget',
      hs_internal_meeting_notes: 'Nasturtium private',
      hs_timestamp: '2026-12-10T12:00:00.000Z',
    },
  ],
  [
    'tasks',
    '801',
    {
      hs_task_subject: 'Zzprobe follow up',
      hs_task_body: 'Send the Oleander quote',
      hs_task_status: 'NOT_STARTED',
      hs_timestamp: '2026-12-10T12:00:00.000Z',
    },
  ],
  [
    'emails',
    '901',
    {
      hs_email_subject: 'Zzprobe renewal',
      hs_email_text: 'Body mentions Primrose',
      hs_email_direction: 'EMAIL',
      hs_timestamp: '2026-12-10T12:00:00.000Z',
    },
  ],
]

const plain = (kind: string, name: string, more: Obj = {}): Obj => ({
  kind: `properties/${kind}`,
  id: name,
  data: { name, label: name, type: 'string', fieldType: 'text', options: [], ...more },
})

// The shared fixture with its first contact, Rosa Valdez, made last: a search
// that answers in the order records were stored would still name her first.
function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'hubspot-selftest-'))
  const tables = loadFixture('hubspot', 'v1', fixtures())
  const records = (tables.records ?? []) as Obj[]
  const rosa = records.find((record) => record.id === '101')
  if (rosa !== undefined) rosa.createdAt = '2026-06-10T15:00:00.000Z'
  const at = '2026-06-20T15:00:00.000Z'
  for (const [kind, id, properties] of PROBED)
    records.push({ kind, id, properties, createdAt: at, updatedAt: at })
  const settings = (tables.settings ?? []) as Obj[]
  const flag = {
    name: 'zz_opted_in',
    label: 'Opted in',
    type: 'bool',
    fieldType: 'booleancheckbox',
  }
  settings.push(
    { kind: 'properties/contacts', id: flag.name, data: { ...flag, options: [] } },
    { kind: 'owners', id: '73', data: { id: '73', email: 'Gone@Example.com', archived: true } },
    { kind: 'owners', id: '70', data: { id: '70', email: 'early@example.com' } },
    plain('contacts', 'zz_born', { type: 'date' }),
    plain('contacts', 'zz_badge', { hasUniqueValue: true }),
    plain('contacts', 'zz_size', { type: 'number' }),
    plain('contacts', 'closedate', { type: 'datetime' }),
    plain('contacts', 'zz_roles', {
      ...{ type: 'enumeration', fieldType: 'checkbox' },
      options: ['BLOCKER', 'CHAMPION', 'OTHER'].map((value) => ({ value })),
    }),
    plain('companies', 'website'),
    plain('companies', 'lifecyclestage', {
      ...{ type: 'enumeration', fieldType: 'radio' },
      options: ['subscriber', 'lead', 'customer', 'other'].map((value) => ({ value })),
    }),
    plain('tickets', 'closed_date', { type: 'datetime' }),
    plain('tasks', 'hs_task_type'),
    plain('tasks', 'hs_task_priority'),
    ...['hs_object_id', 'name', 'hs_sku'].map((name) => plain('products', name)),
    ...['hs_object_id'].map((name) => plain('line_items', name)),
    ...['products', 'line_items'].map((kind) => plain(kind, 'createdate', { type: 'datetime' })),
    ...['price', 'quantity', 'hs_discount_percentage'].map((name) =>
      plain('line_items', name, { type: 'number' }),
    ),
    plain('line_items', 'amount', { type: 'number', readOnlyValue: true }),
    ...['hs_createdate', 'hs_object_id', 'hs_title'].map((name) => plain('quotes', name)),
    plain('quotes', 'hs_expiration_date', { type: 'datetime' }),
  )
  writeFixture('hubspot', 'v1', root, { ...tables, records, settings })
  return root
}

// One request, as its status beside its answer.
async function ask(at: string, path: string, sent?: Obj | string): Promise<Obj> {
  const response = await fetch(`${at}${path}`, {
    method: sent === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    ...(sent === undefined ? {} : { body: typeof sent === 'string' ? sent : JSON.stringify(sent) }),
  })
  return { ...((await response.json()) as Obj), status: response.status }
}

// What each input is answered, asked one after another.
async function each(
  inputs: string[],
  answer: (input: string) => Promise<JsonValue>,
): Promise<JsonValue[]> {
  const out: JsonValue[] = []
  for (const input of inputs) out.push(await answer(input))
  return out
}

type Row = { id: string; createdAt: string; properties: Obj }

// What a batch says of its first record that failed, or why it was refused.
function fault(answer: Obj): JsonValue {
  const [error] = (answer.errors ?? []) as { message: string; context: Obj }[]
  return error === undefined ? answer.message! : { ...error.context, message: error.message }
}

// A record made for a test, as the sim answers it.
async function create(at: string, kind: string, properties: Obj): Promise<Obj> {
  const answer = await ask(at, `/crm/v3/objects/${kind}/batch/create`, { inputs: [{ properties }] })
  const [row] = (answer.results ?? []) as Obj[]
  if (row === undefined) throw new Error(`hubspot selftest failed: ${JSON.stringify(answer)}`)
  return row
}

const idsOf = (answer: Obj): string[] => (answer.results as { id: string }[]).map((row) => row.id)

// The IDs a search's text finds, in the order the sim answers them.
async function found(at: string, kind: string, query: string, more: Obj = {}): Promise<string[]> {
  const answer = await ask(at, `/crm/v3/objects/${kind}/search`, { query, ...more })
  if (Array.isArray(answer.results)) return idsOf(answer)
  const said = JSON.stringify(answer)
  throw new Error(`hubspot selftest failed: searching ${kind} for ${query} answered ${said}`)
}

// Which of the queries find one record, each asked of that record alone.
async function finding(at: string, kind: string, id: string, queries: string[]): Promise<string[]> {
  const only = [{ filters: [{ propertyName: 'hs_object_id', operator: 'EQ', value: id }] }]
  const hits: string[] = []
  for (const query of queries)
    if ((await found(at, kind, query, { filterGroups: only })).length === 1) hits.push(query)
  return hits
}

// Mirage's hubspot client never sends a search's text, so the corpus reaches
// none of this. Each line is what the real HubSpot answered for the same kind
// of query.
async function text(at: string): Promise<void> {
  eq('a whole word, in any case, the oldest record first', await found(at, 'contacts', 'VALDEZ'), [
    '103',
    '101',
  ])
  eq('the last word by its start', await found(at, 'contacts', 'val'), ['103', '101'])
  eq('never the middle or the end of a word', await found(at, 'contacts', 'aldez'), [])
  eq(
    'words from two properties, the last one by its start',
    await found(at, 'contacts', 'rosa val'),
    ['101'],
  )
  eq('a word before the last is whole', await found(at, 'contacts', 'ros valdez'), [])
  eq('a star opens a word', await found(at, 'contacts', 'ros* valdez'), ['101'])
  eq('every word is needed, a common one too', await found(at, 'contacts', 'the valdez'), [])
  eq(
    'a property outside the default searched ones is not read',
    await found(at, 'contacts', 'lead'),
    [],
  )
  eq(
    'words a mark joins are pieces of one property',
    [
      await found(at, 'contacts', 'example.com'),
      await found(at, 'contacts', 'park-valdez'),
      await found(at, 'contacts', 'rosa-valdez'),
    ],
    [['102', '103', '101'], ['103'], []],
  )
  eq('a mark around a word is dropped', await found(at, 'contacts', '"Valdez",'), ['103', '101'])
  eq(
    'a ticket by its ID, or the start of it',
    [await found(at, 'tickets', '401'), await found(at, 'tickets', '40')],
    [['401'], ['401']],
  )
  eq(
    'a sort still orders a search',
    await found(at, 'contacts', 'valdez', {
      sorts: [{ propertyName: 'createdate', direction: 'DESCENDING' }],
    }),
    ['101', '103'],
  )
}

// Numbers and codes are words like any other: a mark splits them, nothing
// joins them, and only the query's last word may be a start.
async function numbers(at: string): Promise<void> {
  eq(
    'a number or a code is one word',
    await finding(at, 'contacts', '104', [
      '2026',
      '20',
      'Lot 20',
      '20 Lot',
      '026',
      '02',
      '18Q',
      '18',
      '8Q',
      'Q',
      '2026 18',
    ]),
    ['2026', '20', 'Lot 20', '18Q', '18', '2026 18'],
  )
  eq(
    'a mark splits a code, and its pieces stay in one property',
    await finding(at, 'contacts', '106', [
      '2026-07',
      '2026 07',
      '07-2026',
      '2026-0',
      '202607',
      '#K-1047',
      '1047',
      '104',
      '1047-K',
      'K-10',
      'K1047',
      '42',
    ]),
    ['2026-07', '2026 07', '07-2026', '2026-0', '#K-1047', '1047', '104', '1047-K', 'K-10', '42'],
  )
  eq(
    'an amount is the words its marks leave',
    await finding(at, 'tickets', '451', [
      'Crossing 20',
      '20 Crossing',
      '$1,250.00',
      '1,250',
      '250',
      '1250',
      '1250.00',
      '12/31',
      '31/12',
      '1231',
      '00417',
      '004',
      '417',
      'PO 004',
      'PO 417',
    ]),
    ['Crossing 20', '$1,250.00', '1,250', '250', '12/31', '31/12', '00417', '004', 'PO 004'],
  )
}

// A contact's phone and mobile are also read as numbers: by their digits
// without the country code, however the query spaces them, and with the code
// as one more word.
async function phones(at: string): Promise<void> {
  eq(
    'a phone by its digits, from their start',
    await finding(at, 'contacts', '104', [
      '5125550147',
      '512555',
      '512 5550147',
      '05125550147',
      '0512',
      '051',
      '5550147',
      '125550147',
      '147',
      '0147',
      '555-0147',
    ]),
    ['5125550147', '512555', '512 5550147', '05125550147', '0512', '0147', '555-0147'],
  )
  eq(
    'a phone with its country code is one word',
    await finding(at, 'contacts', '104', [
      '15125550147',
      '+15125550147',
      '151255',
      'Uvalde 15125550147',
      '0015125550147',
      '151255501479999',
      '15125550147 zzzz',
    ]),
    ['15125550147', '+15125550147', '151255', 'Uvalde 15125550147'],
  )
  eq(
    'a query that opens with the whole number finds it, whatever follows',
    await finding(at, 'contacts', '104', [
      '5125550147 Uvalde',
      '5125550147 zzzz',
      '512 555 0147 9999',
      'Uvalde 5125550147',
      'Lot 51255',
      '512555 Uvalde',
      '512 5125550147',
      '1 512 555 0147 9',
    ]),
    ['5125550147 Uvalde', '5125550147 zzzz', '512 555 0147 9999'],
  )
  eq(
    'a phone stored as bare digits, asked with marks',
    await finding(at, 'contacts', '105', [
      '512 555 0111',
      '(512) 555-0111',
      '512-555-01',
      '15125550111',
      '1512555011',
      'Depot 512555',
      '512-555-0111 Wetherill',
      '0111',
      '555-0111',
      '1 512 555 0111',
      '1-512-555-0111',
      'Wetherill 512-555-0111',
      '512555 Depot',
      '151255501119',
    ]),
    [
      '512 555 0111',
      '(512) 555-0111',
      '512-555-01',
      '15125550111',
      '1512555011',
      'Depot 512555',
      '512-555-0111 Wetherill',
    ],
  )
  eq(
    'a country code of two digits, and a fax that is only words',
    await finding(at, 'contacts', '106', [
      '442079460958',
      '4420',
      '2079460958',
      '207946',
      '020 7946 0958',
      '0207946',
      '7946 0958',
      '79460958',
      '00442079460958',
      '020',
      '555-0100',
      '5550100',
    ]),
    [
      '442079460958',
      '4420',
      '2079460958',
      '207946',
      '020 7946 0958',
      '0207946',
      '7946 0958',
      '555-0100',
    ],
  )
  eq(
    'an extension is not part of the number, and a mobile is read like a phone',
    await finding(at, 'contacts', '107', [
      '5125550188',
      '5125550188204',
      '5125550188999',
      'x204',
      '204',
      '15125550188',
      '15125550188204',
      '7375550123',
      '17375550123',
      '512-555-0155',
      '5125550155',
    ]),
    [
      '5125550188',
      '5125550188204',
      '5125550188999',
      'x204',
      '15125550188',
      '7375550123',
      '17375550123',
      '512-555-0155',
    ],
  )
  eq(
    'a leading zero is dropped, and then no country code is added',
    await finding(at, 'contacts', '108', [
      '5125550147',
      '05125550147',
      '005125550147',
      '0512555',
      '15125550147',
      '105125550147',
    ]),
    ['5125550147', '05125550147', '005125550147', '0512555'],
  )
  eq(
    'a short number has no country code, and a value that opens with a word is no number',
    await finding(at, 'contacts', '109', [
      '5550142',
      '555 0142',
      '0142',
      '512-555-0133',
      'call',
      '5125550133',
      '15125550133',
    ]),
    ['5550142', '555 0142', '0142', '512-555-0133', 'call'],
  )
  eq(
    'a leading 1 without a plus is the country code',
    await finding(at, 'contacts', '110', [
      '5125550147',
      '15125550147',
      '1512555',
      '512555',
      '115125550147',
    ]),
    ['5125550147', '15125550147', '1512555', '512555'],
  )
  eq(
    'a country code of three digits, and of one',
    [
      await finding(at, 'contacts', '111', [
        '12345678',
        '35312345678',
        '012345678',
        '3531',
        '123',
        '312345678',
        '5312345678',
      ]),
      await finding(at, 'contacts', '112', [
        '4951234567',
        '74951234567',
        '04951234567',
        '4951',
        '84951234567',
        '951234567',
      ]),
    ],
    [
      ['12345678', '35312345678', '012345678', '3531', '123'],
      ['4951234567', '74951234567', '04951234567', '4951'],
    ],
  )
  eq(
    "a company's phone is only its words",
    await finding(at, 'companies', '202', [
      '2026',
      'Fund 20',
      '20 Fund',
      '18Q',
      '512-555-0166',
      '0166',
      '5125550166',
      '15125550166',
      '5550166',
    ]),
    ['2026', 'Fund 20', '18Q', '512-555-0166', '0166'],
  )
}

// Calls, meetings, tasks and emails: the title or subject and the body as it
// is stored, and nothing else of the record.
async function activities(at: string): Promise<void> {
  eq(
    'a call by its title and by its notes as stored, markup and all',
    await finding(at, 'calls', '602', [
      'Zzprobe',
      'Rosa',
      'thistle',
      'href',
      'em Rosa',
      'html',
      'head',
      'body',
    ]),
    ['Zzprobe', 'Rosa', 'thistle', 'href', 'em Rosa'],
  )
  eq(
    'a call by its notes, never by its status',
    await finding(at, 'calls', '601', ['voicemail', 'COMPLETED']),
    ['voicemail'],
  )
  eq(
    'a meeting, a task and an email by their searched text alone',
    [
      await finding(at, 'meetings', '701', ['walkthrough', 'Marigold', 'Nasturtium']),
      await finding(at, 'tasks', '801', ['follow', 'Oleander', 'NOT_STARTED']),
      await finding(at, 'emails', '901', ['renewal', 'Primrose']),
    ],
    [['walkthrough', 'Marigold'], ['follow', 'Oleander'], ['renewal']],
  )
}

// The account a world's settings name, in every answer that says its ID.
async function portal(at: string): Promise<void> {
  const load = async (data: JsonValue, id = 'account'): Promise<JsonValue> =>
    (await ask(at, '/_world/rows', { settings: [{ kind: 'account', id, data }] })).status ?? null
  const said = async (): Promise<JsonValue> => {
    const { portalId = null, accountType = null } = await ask(at, '/account-info/v3/details')
    const texts: string[] = []
    for (const kind of ['contacts', 'calls', 'tasks', 'emails', 'notes']) {
      const page = await ask(at, `/crm/v3/objects/${kind}?limit=1`)
      texts.push(JSON.stringify(page.results))
    }
    const change = async (kind: string, id: string, properties: Obj): Promise<Obj> => {
      const answer = await ask(at, `/crm/v3/objects/${kind}/batch/update`, {
        inputs: [{ id, properties }],
      })
      return answer.status === 400 ? answer : {}
    }
    for (const refused of [
      await change('companies', '201', { nope: 'x' }),
      await change('contacts', '101', { email: 'marcus@example.com' }),
      await change('calls', '601', { hs_timestamp: 'soon' }),
    ])
      texts.push(JSON.stringify(refused).replaceAll('\\', ''))
    const ids = texts.map((text) => [
      ...new Set(
        [...text.matchAll(/(?:hubspot\.com\/\w+\/|portalId\W+|Portal )(\d+)/g)].map((m) => m[1]!),
      ),
    ])
    const hosts = [...new Set(texts.join().match(/app[\w-]*\.hubspot\.com/g))]
    return [portalId, accountType, hosts.join(), ...ids.map((all) => all.join())]
  }
  const eight = (id: string): string[] => Array.from({ length: 8 }, () => id)
  eq('an account no setting names', await said(), [
    123456,
    'STANDARD',
    'app.hubspot.com',
    ...eight('123456'),
  ])
  eq(
    'an account is an object, its portal ID a whole number and its domain a host',
    [
      await load({ portalId: '77' }),
      await load({ portalId: 7.5 }),
      await load({ portalId: null }),
      await load([{ portalId: 5 }]),
      await load('null'),
      await load('no JSON'),
      await load({ uiDomain: 5 }),
      await load({ uiDomain: '' }),
      await load({ uiDomain: 'https://app.hubspot.com' }),
      await load({ uiDomain: 'a b.com' }),
    ],
    [400, 400, 400, 400, 400, 400, 400, 400, 400, 400],
  )
  const named = { portalId: 48213377, accountType: 'SANDBOX', uiDomain: 'app-eu1.hubspot.com' }
  eq('a setting names the account', await load(named), 200)
  eq('and no second one does', await load(named, 'other'), 400)
  eq('and every answer says it', await said(), [
    48213377,
    'SANDBOX',
    'app-eu1.hubspot.com',
    ...eight('48213377'),
  ])
  eq(
    "what the setting leaves out is as in HubSpot's own example",
    await ask(at, '/account-info/v3/details'),
    {
      portalId: 48213377,
      accountType: 'SANDBOX',
      timeZone: 'US/Eastern',
      companyCurrency: 'USD',
      additionalCurrencies: [],
      utcOffset: '-05:00',
      utcOffsetMilliseconds: -18000000,
      uiDomain: 'app-eu1.hubspot.com',
      dataHostingLocation: 'na1',
      status: 200,
    },
  )
}

// What a run creates: IDs that look like HubSpot's, listed by ID and searched by
// age, so a page's cursor, the next ID, neither skips a record nor repeats one.
async function made(at: string): Promise<void> {
  const tickets = '/crm/v3/objects/tickets'
  const properties = { subject: 'Zzminted', hs_pipeline_stage: '1' }
  const inputs = Array.from({ length: 6 }, () => ({ properties }))
  const created = idsOf(await ask(at, `${tickets}/batch/create`, { inputs })).reverse()
  check(
    'a created record has an ID of 11 or 12 digits, the same on every run',
    created[0] === '145312090404' && created.every((id) => /^[1-9]\d{10,11}$/.test(id)),
    created.join(),
  )
  eq('a search lists them oldest first', await found(at, 'tickets', 'Zzminted'), created)
  const byId = [...created].sort((a, b) => Number(a) - Number(b))
  for (const sort of ['subject', '-subject', 'nope'])
    eq(
      `a sort by ${sort}, which tells none apart, lists them by ID`,
      await found(at, 'tickets', 'Zzminted', { sorts: [sort] }),
      byId,
    )
  const listed: string[] = []
  let next: string | undefined = '0'
  while (next !== undefined && listed.length < 100) {
    const page = await ask(at, `${tickets}?limit=1&after=${next}`)
    listed.push(...idsOf(page))
    next = (page.paging as { next: { after: string } } | undefined)?.next.after
  }
  const all = idsOf(await ask(at, `${tickets}?limit=100`))
  eq('paging reaches every record once, by ID', listed, all)
  eq(
    'and the created ones are among them',
    all.filter((id) => created.includes(id)),
    byId,
  )
}

// A refusal as its status, category, message and what it names; an answer as
// its IDs and cursor.
function told(answer: Obj): JsonValue {
  const { status = null, category = null, message = null, context = null, errors = null } = answer
  if (status !== 200) return [status, category, message, context ?? errors]
  const paging = answer.paging as { next: { after: string } } | undefined
  return [idsOf(answer).join(), paging?.next.after ?? null]
}

const bad = (message: string, more: JsonValue = null): JsonValue => [
  400,
  'VALIDATION_ERROR',
  message,
  more,
]

// Each line is what the real HubSpot answered to the same request.
async function lists(at: string): Promise<void> {
  const contacts = '/crm/v3/objects/contacts'
  const list = async (query: string): Promise<JsonValue> => told(await ask(at, contacts + query))
  const every = '101,102,103,104,105,106,107,108,109,110'
  const unread = [400, null, 'Unable to parse value for query parameter: limit', null]
  for (const limit of ['abc', '1.5', '99999999999', '-99999999999'])
    eq(`a list's limit of ${limit} is not read`, await list(`?limit=${limit}`), unread)
  for (const limit of ['0', '-1'])
    eq(
      `a list's limit of ${limit} is too low`,
      await list(`?limit=${limit}`),
      bad('Limit must be greater than or equal to 1.', { limit: [limit] }),
    )
  eq("a list's empty limit is the default", await list('?limit='), [every, '111'])
  for (const after of ['', 'abc', '1.5', '1e3', '0x10', ' 1', '99999999999999999999999'])
    eq(
      `a list's cursor of '${after}' is refused`,
      await list(`?after=${encodeURIComponent(after)}`),
      bad('Invalid paging token provided.', { after: [`Optional[${after}]`] }),
    )
  eq(
    'a list with two faults names both',
    await list('?limit=101&after=abc'),
    bad('Error validating request.', [
      {
        message: 'You can only request at most 100 objects in one request.',
        context: { limit: ['101'] },
      },
      { message: 'Invalid paging token provided.', context: { after: ['Optional[abc]'] } },
    ]),
  )
  eq(
    "a list's cursor may open with a zero, and lie before or past every record",
    [
      await list('?limit=1&after=01'),
      await list('?after=-1'),
      await list('?after=999999999999999'),
    ],
    [
      ['101', '102'],
      ['', null],
      ['', null],
    ],
  )
  eq(
    'archived records are listed alone, and none is archived',
    [await list('?archived=true'), await list('?archived=TRUE'), await list('?archived=false')],
    [
      ['', null],
      ['', null],
      [every, '111'],
    ],
  )
  const names = async (query: string): Promise<string> => {
    const [first] = (await ask(at, contacts + query)).results as { properties: Obj }[]
    return Object.keys(first?.properties ?? {}).join()
  }
  eq(
    "a list's properties: its defaults, none, and one parameter each",
    [
      await names('?limit=1'),
      await names('?limit=1&properties='),
      await names('?limit=1&properties=email&properties=phone'),
    ],
    [
      'createdate,email,firstname,hs_object_id,lastmodifieddate,lastname',
      'createdate,hs_object_id,lastmodifieddate',
      'createdate,email,hs_object_id,lastmodifieddate,phone',
    ],
  )
  const inputs = [{ id: '102' }, { id: 102 }, { id: 999 }]
  const again = await ask(at, `${contacts}/batch/read`, { inputs })
  eq(
    'a record asked for twice is read once, and a number is an ID as text',
    [idsOf(again), (again.errors as { context: JsonValue }[])[0]!.context],
    [['102'], { ids: ['999'] }],
  )
  const badge = { name: 'badge', type: 'string', options: [], hasUniqueValue: true }
  const day = '2026-06-21T15:00:00.000Z'
  await ask(at, '/_world/rows', {
    settings: [{ kind: 'properties/contacts', id: 'badge', data: badge }],
    records: [
      {
        kind: 'contacts',
        id: '113',
        properties: { lastname: 'Dogwood', badge: 'Zq7', email: 'Dog@Example.com' },
        createdAt: day,
        updatedAt: day,
      },
    ],
  })
  const read = async (idProperty: JsonValue, id: string): Promise<JsonValue> => {
    const answer = await ask(at, `${contacts}/batch/read`, { idProperty, inputs: [{ id }] })
    const [error] = (answer.errors ?? []) as { context: JsonValue }[]
    return [answer.status ?? null, idsOf(answer).join(), error?.context ?? null]
  }
  eq(
    'a record is read by a property whose value is its own, and by no other',
    [
      await read('email', 'MARCUS@example.com'),
      await read('email', 'dog@example.com'),
      await read('hs_object_id', '102'),
      await read(null, '102'),
      await read('badge', 'Zq7'),
      await read('badge', 'zq7'),
      await read('email', ''),
      await read('email', '102'),
      await read('firstname', 'Marcus'),
      await read('nope', 'x'),
    ],
    [
      [200, '102', null],
      [200, '113', null],
      [200, '102', null],
      [200, '102', null],
      [200, '113', null],
      [207, '', { ids: ['zq7'] }],
      [207, '', { ids: [''] }],
      [207, '', { ids: ['102'] }],
      [207, '', { ids: ['Marcus'] }],
      [207, '', { ids: ['x'] }],
    ],
  )
  const twice = await ask(at, `${contacts}/batch/read`, {
    idProperty: 'email',
    inputs: [{ id: 'MARCUS@example.com' }, { id: 'marcus@example.com' }],
  })
  eq(
    'an email asked for in two cases finds its contact once',
    [twice.status!, idsOf(twice), twice.numErrors!],
    [207, ['102'], 1],
  )
  const write = async (how: string, email: JsonValue, id?: string): Promise<JsonValue> => {
    const inputs = [{ ...(id === undefined ? {} : { id }), properties: { email } }]
    const { status, message = null } = await ask(at, `${contacts}/batch/${how}`, { inputs })
    return [status!, message]
  }
  eq(
    'an email in another case is still taken, though not by its own contact',
    [
      await write('create', 'Marcus@Example.com'),
      await write('create', 'dog@example.com'),
      await write('update', 'DOG@example.com', '113'),
    ],
    [
      [409, 'Contact already exists. Existing ID: 102'],
      [409, 'Contact already exists. Existing ID: 113'],
      [200, null],
    ],
  )
  eq(
    'an email that is a number is refused',
    ((await write('update', 5, '113')) as JsonValue[])[0],
    400,
  )
  const calls = async (query: string): Promise<JsonValue> => {
    const path = `/crm/v4/objects/contacts/101/associations/calls${query}`
    const answer = await ask(at, path)
    const { status = null, category = null, message = null, context = null } = answer
    if (status !== 200) return [status, category, message, context]
    return (answer.results as { toObjectId: number }[]).map((row) => row.toObjectId)
  }
  eq(
    "a record's links have a limit and a cursor of their own",
    [
      await calls('?limit='),
      await calls('?limit=0'),
      await calls('?after=-1'),
      await calls('?after=601'),
      await calls('?limit=abc'),
      await calls('?limit=-1'),
      await calls('?limit=501&after=abc'),
      await calls('?after=abc'),
      await calls('?after='),
    ],
    [
      [601],
      [],
      [601],
      [],
      unread,
      [400, 'API_LIMIT', 'Limit must be between 0 and 500.', { limit: ['-1'] }],
      [400, 'API_LIMIT', 'Limit must be between 0 and 500.', { limit: ['501'] }],
      bad('Given invalid after value abc', { after: ['Optional[abc]'] }),
      bad('Given invalid after value ', { after: ['Optional[]'] }),
    ],
  )
}

// Each line is what the real HubSpot answered to the same request.
async function searches(at: string): Promise<void> {
  const search = async (body: Obj): Promise<JsonValue> =>
    told(await ask(at, '/crm/v3/objects/contacts/search', { query: 'valdez', ...body }))
  eq(
    'a sort may be a name, with a minus to turn it round',
    [
      await search({ sorts: ['createdate'] }),
      await search({ sorts: ['-createdate'] }),
      await search({ sorts: ['-createdate', '-createdate'] }),
      await search({ sorts: [{ propertyName: 'createdate', direction: null }] }),
    ],
    [
      ['103,101', null],
      ['101,103', null],
      ['101,103', null],
      ['103,101', null],
    ],
  )
  eq(
    'a search takes one sort',
    await search({ sorts: ['createdate', '-createdate'] }),
    bad('too many sorts (count: 2, max allowed: 1)'),
  )
  for (const direction of ['UP', 'descending', ''])
    eq(
      `a direction of '${direction}' is refused`,
      await search({ sorts: [{ propertyName: 'createdate', direction }] }),
      bad(`Invalid input JSON: No enum constant .${direction}`),
    )
  eq('a sort names its property', await search({ sorts: [{ direction: 'DESCENDING' }] }), [
    400,
    null,
    'Invalid input JSON: Cannot build SortField, some of required attributes are not set ' +
      '[propertyName]',
    null,
  ])
  eq(
    "a search's limit may be text or a fraction, and none at all is 0",
    [
      await search({ limit: '1' }),
      await search({ limit: 1.9 }),
      await search({ limit: 0 }),
      await search({ limit: null }),
      await search({ limit: '' }),
    ],
    [
      ['103', '1'],
      ['103', '1'],
      ['', '0'],
      ['', '0'],
      ['', '0'],
    ],
  )
  eq(
    "a search's cursor may be a number, empty, or past every record",
    [
      await search({ after: 1 }),
      await search({ after: '01' }),
      await search({ after: '' }),
      await search({ after: null }),
      await search({ after: 9990 }),
    ],
    [
      ['101', null],
      ['101', null],
      ['103,101', null],
      ['103,101', null],
      ['', null],
    ],
  )
  for (const [field, value] of [
    ['limit', 'x'],
    ['limit', '1.5'],
    ['after', 'abc'],
    ['after', '1.5'],
    ['after', '2147483648'],
  ] as const)
    eq(
      `a search's ${field} of ${value} is not read`,
      await search({ [field]: value }),
      bad(`Invalid input JSON: unable to deserialize field "${field}". Invalid value: ${value}`),
    )
  const low = 'limit must be in range [0..200] (actual value: -1)'
  eq("a search's limit is not below 0", await search({ limit: -1 }), bad(low, { limit: ['-1'] }))
  eq(
    'a search with two faults names both',
    await search({ limit: -1, sorts: ['a', 'b'] }),
    bad('Error validating request.', [
      { message: low, context: { limit: ['-1'] } },
      { message: 'too many sorts (count: 2, max allowed: 1)' },
    ]),
  )
  const far =
    'This endpoint is limited to 10000 total results for any given query. ' +
    'Try adding filters or updating your query to return fewer results.'
  eq(
    'and three, in the order HubSpot checks them',
    await search({ limit: 300, after: 20000, sorts: ['a', 'b'] }),
    bad('Error validating request.', [
      {
        message: 'limit must be in range [0..200] (actual value: 300)',
        context: { limit: ['300'] },
      },
      { message: far, context: { after: ['20000'] } },
      { message: 'too many sorts (count: 2, max allowed: 1)' },
    ]),
  )
  const wrong = [400, null, 'There was a problem with the request.', null]
  eq(
    'a search never starts below 0 nor reads past its 10,000th record',
    [
      await search({ after: '-1' }),
      await search({ after: 9991 }),
      await search({ after: 10000 }),
      await search({ after: 10001, limit: 1 }),
    ],
    [wrong, wrong, wrong, [400, 'API_LIMIT', far, { after: ['10001'] }]],
  )
}

// What the real HubSpot answered to the same filters, but for the line and column
// it names in a body it cannot read.
async function filters(at: string): Promise<void> {
  const search = async (body: Obj): Promise<JsonValue> =>
    told(await ask(at, '/crm/v3/objects/contacts/search', body))
  const one = (filter: JsonValue): Promise<JsonValue> =>
    search({ filterGroups: [{ filters: [filter] }] })
  const rosa = { propertyName: 'email', operator: 'EQ', value: 'rosa@example.com' }
  eq(
    'filters may stand outside a group, and a group may have none',
    [
      await search({ filters: [rosa] }),
      await search({ filters: [rosa], filterGroups: [] }),
      await search({ limit: 1, filters: [], filterGroups: null, sorts: null }),
      await search({ limit: 1, filterGroups: [{}, { filters: [rosa] }] }),
    ],
    [
      ['101', null],
      ['101', null],
      ['102', '1'],
      ['102', '1'],
    ],
  )
  eq('but never both', await search({ filters: [rosa], filterGroups: [{ filters: [rosa] }] }), [
    400,
    'API_LIMIT',
    'cannot accept both filters and filterGroups',
    null,
  ])
  const many = Array.from({ length: 6 }, (_, n) => ({ ...rosa, value: `p${String(n)}` }))
  eq(
    'which is one more fault, and fewer filters fit outside a group than in one',
    [
      await search({ limit: -1, filters: [rosa], filterGroups: [{}] }),
      await search({ filters: many }),
      await search({ filterGroups: [{ filters: many }] }),
      await search({ filters: [rosa, rosa, rosa, rosa, rosa, rosa] }),
    ],
    [
      bad('Error validating request.', [
        {
          message: 'limit must be in range [0..200] (actual value: -1)',
          context: { limit: ['-1'] },
        },
        { message: 'cannot accept both filters and filterGroups' },
      ]),
      bad('too many filters (count: 6, max allowed: 5)'),
      ['', null],
      ['101', null],
    ],
  )
  eq(
    'a number is read as its text',
    [
      await one({ propertyName: 'hs_object_id', operator: 'EQ', value: 101 }),
      await one({ propertyName: 'hs_object_id', operator: 'IN', values: [101] }),
      await search({ query: 5125550188 }),
    ],
    [
      ['101', null],
      ['101', null],
      ['107', null],
    ],
  )
  const email = { propertyName: 'email' }
  const blank = "value must be non-empty and non-blank, if specified {propertyName: 'email'}"
  const operators =
    'Enum type must be one of: [IN, NOT_HAS_PROPERTY, LT, EQ, GT, NOT_IN, GTE, ' +
    'CONTAINS_TOKEN, HAS_PROPERTY, LTE, NOT_CONTAINS_TOKEN, BETWEEN, NEQ]'
  const wrong: [JsonValue, string][] = [
    [null, 'filters element'],
    [{ ...email }, 'Some required fields were not set: [operator]'],
    [{ operator: 'EQ', value: 'a' }, 'Some required fields were not set: [propertyName]'],
    [{ ...email, operator: 'EQUALS', value: 'a' }, operators],
    [{ ...email, operator: 'EQ' }, 'operator EQ requires a value'],
    [{ ...email, operator: 'NOT_IN', value: 'a' }, 'operator NOT_IN requires values'],
    [{ ...email, operator: 'BETWEEN' }, 'Error validating request.'],
    [{ ...email, operator: 'BETWEEN', value: 'a' }, 'operator BETWEEN requires a highValue'],
    [{ ...email, operator: 'HAS_PROPERTY', value: 'a' }, 'operator HAS_PROPERTY requires no value'],
    [{ ...email, operator: 'EQ', value: ' ' }, blank],
    [
      { ...email, operator: 'BETWEEN', value: 'a', highValue: '' },
      blank.replace('value', 'highValue'),
    ],
    [
      { ...email, operator: 'EQ', value: 'a', values: ['b'] },
      'value and values are mutually exclusive',
    ],
  ]
  for (const [filter, message] of wrong)
    eq(
      `a filter of ${JSON.stringify(filter)} is refused`,
      await one(filter),
      bad(`Invalid input JSON: ${message}`),
    )
  eq(
    'an empty operator is refused by its place, and a number is no property',
    [
      await search({ filters: [{ ...email, operator: '', value: 'a' }] }),
      await search({
        filterGroups: [
          {},
          { filters: [{ ...email, operator: 'HAS_PROPERTY' }, { operator: ' ' }] },
        ],
      }),
      await search({ filters: [{ propertyName: 5, operator: 'HAS_PROPERTY' }] }),
      await search({ sorts: [{ propertyName: 5 }] }),
    ],
    [
      bad('Invalid input JSON: unable to deserialize field "filters[0].operator". Invalid value: '),
      bad(
        'Invalid input JSON: unable to deserialize field "filterGroups[1].filters[1].operator". ' +
          'Invalid value: ',
      ),
      [400, null, 'There was a problem with the request.', null],
      [
        400,
        null,
        'Invalid input JSON: Cannot build SortField, some of required attributes are not set ' +
          '[propertyName]',
        null,
      ],
    ],
  )
  for (const field of ['sorts', 'filters', 'filterGroups', 'properties'])
    eq(
      `${field} are a list`,
      await search({ [field]: 'createdate' }),
      bad(`Invalid input JSON: Cannot deserialize value of "${field}"`),
    )
  eq(
    'a group and a sort are no null',
    [await search({ filterGroups: [null] }), await search({ sorts: [null] })],
    [bad('Invalid input JSON: filterGroups element'), bad('Invalid input JSON: sorts element')],
  )
  const last = async (operator: string, value: string, more: Obj = {}): Promise<JsonValue> => {
    const filters = [{ propertyName: 'lastname', operator, value, ...more }]
    const answer = await ask(at, '/crm/v3/objects/contacts/search', { filters })
    return (answer.total as number) > 0
  }
  eq(
    'a range reads the text it compares in lower case, and its own ends as typed',
    [
      await last('LTE', 'zz'),
      await last('LTE', 'ZZ'),
      await last('LT', 'ZZ'),
      await last('GT', 'ZZ'),
      await last('GTE', 'ZZ'),
      await last('BETWEEN', 'A', { highValue: 'zz' }),
      await last('BETWEEN', 'A', { highValue: 'ZZ' }),
      await last('BETWEEN', 'ZZ', { highValue: 'zz' }),
      await last('EQ', 'VALDEZ'),
    ],
    [true, false, false, true, true, true, false, true, true],
  )
  const state = async (operator: string, sent: string, listed = false): Promise<JsonValue> => {
    const filter = { propertyName: 'hs_task_status', operator }
    const filters = [
      { propertyName: 'hs_object_id', operator: 'EQ', value: '801' },
      { ...filter, ...(listed ? { values: [sent] } : { value: sent }) },
    ]
    return (await ask(at, '/crm/v3/objects/tasks/search', { filters })).total!
  }
  const option = async (sent: string): Promise<JsonValue> => [
    await state('EQ', sent),
    await state('NEQ', sent),
    await state('GTE', sent),
    await state('LTE', sent),
    await state('CONTAINS_TOKEN', sent),
    await state('NOT_CONTAINS_TOKEN', sent),
    await state('IN', sent, true),
    await state('NOT_IN', sent, true),
  ]
  eq(
    'an option is compared in the case it has',
    [await option('NOT_STARTED'), await option('not_started')],
    [
      [1, 0, 1, 1, 1, 0, 1, 0],
      [0, 1, 0, 1, 0, 1, 0, 1],
    ],
  )
  const same = { filters: [{ ...email, operator: 'HAS_PROPERTY' }] }
  eq(
    'a group sent six times is one',
    (await ask(at, '/crm/v3/objects/contacts/search', { filterGroups: Array(6).fill(same) }))
      .status,
    200,
  )
  const none = { ...email, operator: 'IN', values: [] }
  const low = 'limit must be in range [0..200] (actual value: -1)'
  eq(
    'a list of no values is one more fault, and an unread body comes before any',
    [
      await one(none),
      await search({ filters: [none] }),
      await search({ limit: -1, sorts: ['a', 'b'], filterGroups: [{ filters: [none] }] }),
      await search({ limit: -1, filters: [{ ...email, operator: 'EQ' }] }),
    ],
    [
      bad('filters are invalid'),
      bad('filters are invalid'),
      bad('Error validating request.', [
        { message: low, context: { limit: ['-1'] } },
        { message: 'too many sorts (count: 2, max allowed: 1)' },
        { message: 'filters are invalid' },
      ]),
      bad('Invalid input JSON: operator EQ requires a value'),
    ],
  )
}

// A body HubSpot cannot read, and a batch read's inputs it takes or refuses.
async function bodies(at: string): Promise<void> {
  const contacts = '/crm/v3/objects/contacts'
  const said = async (path: string, sent: string): Promise<JsonValue> => {
    const answer = await ask(at, `${contacts}/${path}`, sent)
    const { status = null, category = null, message = null, errors = null } = answer
    return [status, category, message, errors]
  }
  const unread = 'Invalid input JSON: Cannot deserialize the body'
  for (const path of ['search', 'batch/read', 'batch/create', 'batch/update'])
    eq(
      `${path} refuses a body that is no object`,
      [
        await said(path, '{bad'),
        await said(path, 'null'),
        await said(path, ''),
        await said(path, '[]'),
        await said(path, '5'),
      ],
      [
        [400, null, 'Invalid input JSON: Unexpected character', null],
        [400, null, 'validation error', ['The request body may not be null']],
        [
          400,
          'VALIDATION_ERROR',
          'Invalid JSON input: a request body was expected, but none found',
          null,
        ],
        [400, 'VALIDATION_ERROR', unread, null],
        [400, 'VALIDATION_ERROR', unread, null],
      ],
    )
  const read = (sent: Obj): Promise<JsonValue> => said('batch/read', JSON.stringify(sent))
  const many = (count: number, id = 'x'): Obj => ({
    inputs: Array.from({ length: count }, (_, i) => ({ id: `${id}${id === 'x' ? i : ''}` })),
  })
  const over =
    'The maximum number of inputs supported in a batch is 100. ' +
    'Please reduce the number of items and try again'
  eq(
    'a batch has at most 100 inputs, a record read twice counting once',
    [
      ((await read(many(100))) as JsonValue[])[0]!,
      ((await read(many(101, '101'))) as JsonValue[])[0]!,
      await read(many(101)),
      await said('batch/create', JSON.stringify(many(101))),
      await said('batch/update', JSON.stringify(many(101))),
    ],
    [
      207,
      200,
      [400, 'VALIDATION_ERROR', over, null],
      [400, 'VALIDATION_ERROR', over, null],
      [400, 'VALIDATION_ERROR', over, null],
    ],
  )
  const noId = 'Invalid input JSON: Some required fields were not set: [id]'
  eq(
    'a batch read may ask for nothing, and each input has an ID',
    [
      await read({}),
      await read({ inputs: null }),
      await read({ inputs: [null] }),
      await read({ inputs: [{}] }),
      await read({ inputs: [{ id: null }] }),
      await read({ inputs: 'x' }),
      await read({ inputs: [], properties: 'email' }),
    ],
    [
      [200, null, null, null],
      [200, null, null, null],
      [400, null, 'Input IDs must be non-null.', null],
      [400, 'VALIDATION_ERROR', noId, null],
      [400, 'VALIDATION_ERROR', noId, null],
      [400, 'VALIDATION_ERROR', 'Invalid input JSON: Cannot deserialize value of "inputs"', null],
      [
        400,
        'VALIDATION_ERROR',
        'Invalid input JSON: Cannot deserialize value of "properties"',
        null,
      ],
    ],
  )
}

// Every type goes by several names, in a path and in a list's `associations`.
async function names(at: string): Promise<void> {
  const one = async (kind: string): Promise<JsonValue> => {
    const {
      status,
      results = null,
      message = null,
    } = await ask(at, `/crm/v3/objects/${kind}?limit=1`)
    return status === 200 ? (results as { id: string }[]).map((row) => row.id).join() : message
  }
  const asked = [
    'contact',
    'CONTACTS',
    '0-1',
    'note',
    '0-46',
    'meeting',
    'MEETING_EVENT',
    'products',
    'LINE_ITEM',
    'quotes',
  ]
  eq('a type goes by its plural, its singular and its ID, in any case', await each(asked, one), [
    ...['101', '101', '101', '501', '501', '701', '701', '', '', ''],
  ])
  eq(
    'and by nothing else',
    await each(['event', 'constructor', 'nope'], one),
    ['event', 'constructor', 'nope'].map((name) => `Unable to infer object type from: ${name}`),
  )
  const page = await ask(at, '/crm/v3/objects/0-1?limit=1&properties=EMAIL,%20Phone')
  const [first] = page.results as { properties: Obj }[]
  eq(
    'a property is asked for in any case and answered in its own, and the link keeps the path',
    [
      first!.properties.email!,
      first!.properties.phone!,
      (page.paging as { next: { link: string } }).next.link.split('?')[0]!,
    ],
    ['rosa@example.com', '(210) 555-0101', 'https://api.hubapi.com/crm/v3/objects/0-1'],
  )
  const property = async (path: string): Promise<JsonValue> => {
    const { status, name = null } = await ask(at, `/crm/v3/properties/${path}`)
    return [status!, name]
  }
  eq(
    'a property is read in any case, and none is archived',
    [await property('contact/EMAIL'), await property('contacts/email?archived=true')],
    [
      [200, 'email'],
      [404, null],
    ],
  )
  const owners = async (query: string): Promise<JsonValue> =>
    idsOf(await ask(at, `/crm/v3/owners${query}`)).join()
  eq(
    'a deactivated owner is listed alone, and an owner is found by email',
    await each(
      ['', '?archived=true', '?email=OMAR@example.com', '?archived=true&email=gone@example.com'],
      owners,
    ),
    ['70,71,72', '73', '72', '73'],
  )
  const described = await ask(at, '/crm/v3/properties/deals')
  const archived = await ask(at, '/crm/v3/properties/deals?archived=true')
  eq(
    'no property is archived or sensitive unless it says so',
    [(described.results as Obj[])[0]!.dataSensitivity!, archived.results!],
    ['non_sensitive', []],
  )
  const pipeline = await ask(at, '/crm/v3/pipelines/deals/DEFAULT')
  eq('a pipeline is named in any case', pipeline.id, 'default')
  const { results } = await ask(at, '/crm/v3/pipelines/CONTACT')
  const [lifecycle] = results as { id: string; stages: { id: string; metadata: Obj }[] }[]
  eq(
    'the lifecycle stages of a contact are a pipeline',
    [
      lifecycle!.id,
      ...lifecycle!.stages.filter((stage) => stage.metadata.isClosed === 'true').map((s) => s.id),
    ],
    ['contacts-lifecycle-pipeline', 'other'],
  )
}

// How each type of property reads a filter's value. Each line is what the real
// HubSpot answered for a value of the same form.
async function values(at: string): Promise<void> {
  const meets = async (kind: string, id: string, filter: Obj): Promise<JsonValue> => {
    const filters = [{ propertyName: 'hs_object_id', operator: 'EQ', value: id }, filter]
    const { status, total = null } = await ask(at, `/crm/v3/objects/${kind}/search`, { filters })
    return status === 200 ? total : status!
  }
  const amount = async (value: string): Promise<JsonValue> =>
    meets('deals', '301', { propertyName: 'amount', operator: 'EQ', value })
  eq(
    'a number may have commas, spaces around it and a capital exponent',
    await each(['1395', '1,395', ' 1395 ', '01395', '1395.0', '1395.', '1.395E3', '139'], amount),
    [1, 1, 1, 1, 1, 1, 1, 0],
  )
  eq(
    'and any other text is no number',
    await each(['abc', '1.395e3', '+1395', '$1395', '1 395', '0x573', 'NaN', '13*'], amount),
    [400, 400, 400, 400, 400, 400, 400, 400],
  )
  const made = async (value: string, operator = 'EQ'): Promise<JsonValue> =>
    meets('deals', '301', { propertyName: 'createdate', operator, value })
  eq(
    'a moment is its milliseconds, or a time with its zone, or a day',
    [
      ...(await each(
        [
          ...['2026-06-04T15:00:00.000Z', '2026-06-04T15:00:00Z', '2026-06-04T17:00:00+02:00'],
          ...['1780585200000', '2026-06-04t15:00:00z', '2026-06-04'],
        ],
        (value) => made(value),
      )),
      await made('2026-06-04', 'GT'),
      await made('2026-06-05', 'GT'),
    ],
    [1, 1, 1, 1, 1, 0, 1, 0],
  )
  eq(
    'and any other text is no moment',
    await each(
      [
        ...['abc', '2026-06', '06/04/2026', '2026-06-04T15:00:00', '2026-06-04 15:00:00'],
        ...['2026-06-04T15:00Z', '2026-06-04T15:00:00+0000', '2026-02-30', '2026-13-45', '1.5'],
      ],
      (value) => made(value),
    ),
    Array(10).fill(400),
  )
  eq(
    'a filter takes no day before 1653 or after 2285',
    await each(
      ['1652-12-31', '1653-01-02', '2285-12-31', '2286-01-02', '99999999999999'],
      (value) => made(value, 'GT'),
    ),
    [400, 1, 0, 400, 400],
  )
  const listed = async (operator: string, ...list: string[]): Promise<JsonValue> =>
    meets('deals', '301', { propertyName: 'amount', operator, values: list })
  eq(
    'a list is read the same way, and so is the end of a range and a negative',
    [
      await listed('IN', '1,395', '5'),
      await listed('NOT_IN', '1395.0'),
      await listed('IN', '1395', 'abc'),
      await meets('deals', '301', { propertyName: 'amount', operator: 'NEQ', value: 'abc' }),
      await meets('deals', '301', {
        ...{ propertyName: 'amount', operator: 'BETWEEN', value: '1', highValue: 'abc' },
      }),
    ],
    [1, 0, 400, 400, 400],
  )
  const none = { propertyName: 'phone', value: 'zz' }
  eq(
    'an empty property is below nothing, though it differs from everything',
    [
      await meets('contacts', '103', { ...none, operator: 'LTE' }),
      await meets('contacts', '103', { ...none, operator: 'NEQ' }),
    ],
    [0, 1],
  )
  const flagged = await create(at, 'contacts', { zz_opted_in: 'false' })
  const flag = async (value: string): Promise<JsonValue> =>
    meets('contacts', flagged.id as string, { propertyName: 'zz_opted_in', operator: 'EQ', value })
  eq(
    'a flag is true for true or 1, and false for any other text',
    await each(['true', 'TRUE', '1', 'false', '0', 'yes', 't', ' true'], flag),
    [0, 0, 0, 1, 1, 1, 1, 1],
  )
  const unset = async (operator: string, more: Obj): Promise<JsonValue> =>
    meets('contacts', '101', { propertyName: 'zz_opted_in', operator, ...more })
  eq(
    'a flag that is empty is neither',
    [
      await unset('EQ', { value: 'false' }),
      await unset('NEQ', { value: 'false' }),
      await unset('NOT_IN', { values: ['false'] }),
    ],
    [0, 1, 1],
  )
  const stage = async (operator: string, value: string): Promise<JsonValue> =>
    meets('tasks', '801', { propertyName: 'hs_task_status', operator, value })
  eq(
    'an option is matched whole, with no wildcard',
    [await stage('CONTAINS_TOKEN', 'NOT*'), await stage('EQ', 'NOT*')],
    [0, 0],
  )
  const name = async (operator: string, value: string): Promise<JsonValue> =>
    meets('contacts', '101', { propertyName: 'email', operator, value })
  eq(
    'a text takes a wildcard over the whole of it, and no other pattern',
    [
      ...(await each(
        [
          'ro*',
          'RO*',
          '*.com',
          'r*m',
          '*',
          '?osa*',
          'rosa*',
          'osa*',
          'r.*m',
          '*.org',
          'rosa@example.com*com',
          '*@*@*',
        ],
        (value) => name('EQ', value),
      )),
      await name('NEQ', 'ro*'),
      await meets('contacts', '101', { propertyName: 'email', operator: 'IN', values: ['ro*'] }),
    ],
    [1, 1, 1, 1, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0],
  )
}

// What a query's marks and capitals mean, and which letters are the same.
async function words(at: string): Promise<void> {
  const company = "Rosa's Café Norte"
  const { id } = await create(at, 'contacts', { lastname: 'Zürn', company })
  const finds = async (queries: string[]): Promise<string[]> =>
    finding(at, 'contacts', id as string, queries)
  eq(
    'an accent makes no difference, and a possessive is its word',
    await finds([
      'zurn',
      'Zürn',
      'cafe',
      'CAFÉ',
      'rosa cafe',
      'rosa’s cafe',
      'rosas',
      'rosa s norte',
    ]),
    ['zurn', 'Zürn', 'cafe', 'CAFÉ', 'rosa cafe', 'rosa’s cafe'],
  )
  eq(
    'what stands between quotes is whole words of one property, in any order',
    await finds([
      ...['"cafe norte"', '"norte cafe"', '"cafe nor"', '"zurn cafe"', '"zurn" "cafe"'],
      ...['"cafe norte" zz', '"cafe nor', '"', '""'],
    ]),
    ['"cafe norte"', '"norte cafe"', '"zurn" "cafe"', '"cafe nor', '"', '""'],
  )
  eq(
    'AND, OR and NOT join two terms, in capitals alone and never at an end',
    await finds([
      ...['zurn OR zz', 'zz OR zurn', 'zz OR zur', 'zur OR zz', 'zz OR zurn zy', 'zurn zz OR zy'],
      ...['zurn or zz', 'zurn AND cafe', 'zurn AND zz', 'zurn NOT zz', 'zurn NOT cafe'],
      ...['zz OR NOT zy', 'zurn AND NOT zz', 'NOT zz', 'zurn OR', 'OR zurn', 'OR'],
    ]),
    [
      ...['zurn OR zz', 'zz OR zurn', 'zz OR zur', 'zurn zz OR zy', 'zurn AND cafe'],
      ...['zurn NOT zz', 'zurn AND NOT zz'],
    ],
  )
  eq(
    'marks alone find nothing, and a star finds all',
    await finds(["'", '@', '.', '-', '%', '*', '**', ' ']),
    ['*', '**', ' '],
  )
  const { id: dull } = await create(at, 'notes', { hs_note_body: 'x'.repeat(60) })
  const stars = Array(20).fill('*').join('x')
  const began = Date.now()
  eq(
    'many stars are read at once',
    [
      await finding(at, 'notes', dull as string, [`${stars}y`, stars]),
      await finding(at, 'notes', dull as string, [
        'x*x*x',
        'y*x',
        'x*y',
        `${'x'.repeat(40)}*${'x'.repeat(40)}`,
      ]),
      Date.now() - began < 5000,
    ],
    [[stars], ['x*x*x'], true],
  )
  const long = async (length: number): Promise<JsonValue> =>
    (await ask(at, '/crm/v3/objects/contacts/search', { query: 'x'.repeat(length) })).status!
  eq('a query has at most 200 characters', [await long(200), await long(201)], [200, 400])
  const token = async (value: string): Promise<JsonValue> => {
    const filters = [
      { propertyName: 'hs_object_id', operator: 'EQ', value: id! },
      { propertyName: 'company', operator: 'CONTAINS_TOKEN', value },
    ]
    return (await ask(at, '/crm/v3/objects/contacts/search', { filters })).total!
  }
  eq(
    'a filter by word reads its value the same way, but for a word cut short',
    await each(["rosa's", 'cafe', 'zz OR cafe', 'caf', 'caf*'], token),
    [1, 1, 1, 0, 1],
  )
}

// A record's links: in a path, in a list and in a search.
async function linked(at: string): Promise<void> {
  const links = `/crm/v4/objects/contacts`
  const said = async (id: string): Promise<JsonValue> =>
    ((answer) => answer.message ?? (answer.results as Obj[]).length)(
      await ask(at, `${links}/${id}/associations/deals`),
    )
  const usually = 'Object not found.  objectId are usually numeric.'
  eq(
    'a record is named by a whole number above 0, zeros before it or not',
    await each(['101', '0101', 'abc', '1.5', '9'.repeat(20), '0', '-1'], said),
    [
      ...[1, 1, usually, usually, usually],
      ...Array(2).fill('Object not found. objectId is usually positive.'),
    ],
  )
  const extra = await create(at, 'deals', { dealname: 'Second' })
  await fetch(`${at}${links}/0101/associations/default/deals/0${extra.id as string}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${TOKEN}` },
  })
  const page = async (query: string): Promise<JsonValue> => {
    const answer = await ask(at, `${links}/101/associations/deals${query}`)
    const paging = answer.paging as { next: { after: string } } | undefined
    const ids = (answer.results as { toObjectId: number }[]).map((row) => row.toObjectId)
    return [ids.join(), paging?.next.after ?? null]
  }
  eq(
    'a page of links opens after the last ID of the one before',
    await each(['?limit=1', '?limit=1&after=301', '?after=300', '?limit=0'], page),
    [
      ['301', '301'],
      [extra.id!, null],
      [`301,${extra.id as string}`, null],
      ['', '0'],
    ],
  )
  const listed = async (names: string): Promise<JsonValue> => {
    const answer = await ask(at, `/crm/v3/objects/contacts?limit=1&associations=${names}`)
    const [row] = (answer.results ?? []) as { associations?: Obj }[]
    return answer.message ?? row?.associations ?? null
  }
  eq(
    'a list names the links it is asked for, each under its type',
    await each(['call', 'companies,CALLS,', 'emails', 'nope', ''], listed),
    [
      { calls: { results: [{ id: '601', type: 'contact_to_call' }] } },
      {
        companies: {
          results: [
            { id: '201', type: 'contact_to_company' },
            { id: '201', type: 'contact_to_company_unlabeled' },
          ],
        },
        calls: { results: [{ id: '601', type: 'contact_to_call' }] },
      },
      null,
      'Unable to infer object type from: nope',
      'Given empty object or event type id',
    ],
  )
  const by = async (type: string, operator: string, more: Obj = {}): Promise<JsonValue> => {
    const id = { propertyName: 'hs_object_id', operator: 'IN', values: ['101', '102'] }
    const filters = [id, { propertyName: `associations.${type}`, operator, ...more }]
    const answer = await ask(at, '/crm/v3/objects/contacts/search', { filters })
    return answer.status === 200 ? idsOf(answer).join() : answer.status!
  }
  eq(
    'a search finds the records linked to another, or to none of several',
    [
      await by('deal', 'EQ', { value: '301' }),
      await by('DEAL', 'NEQ', { value: '0301' }),
      await by('deal', 'IN', { values: ['301', '302'] }),
      await by('deal', 'NOT_IN', { values: ['301', '302'] }),
      await by('deals', 'EQ', { value: '301' }),
      await by('deal', 'GT', { value: '301' }),
      await by('deal', 'EQ', { value: 'abc' }),
      await by('deal', 'HAS_PROPERTY'),
    ],
    ['101', '102', '102,101', '', 400, 400, 400, 400],
  )
}

// What a write keeps of a value, and a body it cannot read.
async function kept(at: string): Promise<void> {
  const deal = await create(at, 'deals', { dealname: 5, amount: 1500, description: null })
  const { dealname = null, amount = null, description = null } = deal.properties as Obj
  const over = [{ propertyName: 'amount', operator: 'EQ', value: '1500' }]
  const search = await ask(at, '/crm/v3/objects/deals/search', { filters: over })
  eq(
    'a number is kept as its text, null as nothing sent, and a search still reads them',
    [dealname, amount, description, idsOf(search).join()],
    ['5', '1500', null, deal.id!],
  )
  const batch = async (how: string, sent: Obj): Promise<JsonValue> =>
    (await ask(at, `/crm/v3/objects/deals/batch/${how}`, sent)).status!
  eq(
    'an input that is no object, a value that is a list and an update of nothing are refused',
    [
      await batch('create', { inputs: 'x' }),
      await batch('create', { inputs: [null] }),
      await batch('create', { inputs: [5] }),
      await batch('create', { inputs: [{ properties: 'x' }] }),
      await batch('create', { inputs: [{ properties: { dealname: ['a'] } }] }),
      await batch('update', { inputs: [{ properties: { dealname: 'a' } }] }),
      await batch('create', {}),
    ],
    [400, 500, 400, 400, 400, 400, 201],
  )
  const said = async (path: string, sent: Obj): Promise<JsonValue> => {
    const answer = await ask(at, `/crm/v3/objects/${path}`, sent)
    return answer.status === 200 ? idsOf(answer).join() : answer.message!
  }
  const email = { propertyName: 'email', operator: 'HAS_PROPERTY' }
  const only = { propertyName: 'hs_object_id', operator: ' EQ ', value: '101' }
  eq(
    'a filter with a value too many, a null in a list and an operator in spaces',
    [
      await said('contacts/search', { filters: [{ ...email, values: ['a'] }] }),
      await said('contacts/search', { filters: [{ ...email, operator: 'IN', values: [null] }] }),
      await said('contacts/search', { filters: [only] }),
    ],
    [
      'Invalid input JSON: operator HAS_PROPERTY requires no values',
      "Filter 'values' must not contain null",
      '101',
    ],
  )
  eq(
    'a batch read takes an ID alone or with zeros, once, and no null property',
    [
      await said('contacts/batch/read', { inputs: ['101', { id: '0101' }] }),
      await said('contacts/batch/read', { inputs: ['101'], properties: [null] }),
    ],
    ['101', 'Invalid input JSON: properties element'],
  )
  eq(
    'a ticket needs a stage that says something',
    (
      await ask(at, '/crm/v3/objects/tickets/batch/create', {
        inputs: [{ properties: { subject: 'Zz', hs_pipeline_stage: '' } }],
      })
    ).status!,
    400,
  )
  const closing = async (closedate: string): Promise<JsonValue> => {
    const inputs = [{ properties: { closedate } }]
    const answer = await ask(at, '/crm/v3/objects/deals/batch/create', { inputs })
    if (answer.status !== 201) return answer.status!
    return (answer.results as { properties: Obj }[])[0]!.properties.closedate!
  }
  eq(
    'a moment is kept in UTC',
    await each(
      ['2026-01-02', '2026-01-02T03:04:05+02:00', '1767323045678', 'Jan 2 2026', '2026-02-30'],
      closing,
    ),
    ['2026-01-02T00:00:00Z', '2026-01-02T01:04:05Z', '2026-01-02T03:04:05.678Z', 400, 400],
  )
  const ticket = await create(at, 'tickets', {
    subject: 'Zz two',
    hs_pipeline_stage: '1',
    hs_ticket_category: 'BILLING_ISSUE',
  })
  const sorted = async (hs_ticket_category: string): Promise<JsonValue> => {
    const inputs = [{ id: ticket.id!, properties: { hs_ticket_category } }]
    const answer = await ask(at, '/crm/v3/objects/tickets/batch/update', { inputs })
    if (answer.status !== 200) return answer.status!
    return (answer.results as { properties: Obj }[])[0]!.properties.hs_ticket_category!
  }
  eq(
    'an option after a semicolon is added to those checked',
    await each([';PRODUCT_ISSUE', ';BILLING_ISSUE', 'FEATURE_REQUEST', ';NOPE'], sorted),
    ['BILLING_ISSUE;PRODUCT_ISSUE', 'BILLING_ISSUE;PRODUCT_ISSUE', 'FEATURE_REQUEST', 400],
  )
  const typed = async (type: string, body?: string): Promise<JsonValue> => {
    const response = await fetch(
      `${at}/crm/v3/objects/contacts${body === undefined ? '' : '/search'}`,
      {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': type, authorization: `Bearer ${TOKEN}` },
        ...(body === undefined ? {} : { body }),
      },
    )
    return response.status
  }
  eq(
    'a body is JSON by its type, in any case, and a request without one may not say',
    [
      await typed('Application/JSON; charset=utf-8', '{}'),
      await typed('application/jsonx', '{}'),
      await typed('*/*', '{}'),
      await typed('*/*'),
      await typed('text/plain'),
    ],
    [200, 415, 415, 200, 415],
  )
}

// The ends of what a filter, a name and a link reach.
async function edges(at: string): Promise<void> {
  const total = async (kind: string, id: string, filter: Obj): Promise<JsonValue> => {
    const filters = [{ propertyName: 'hs_object_id', operator: 'EQ', value: id }, filter]
    const answer = await ask(at, `/crm/v3/objects/${kind}/search`, { filters })
    return answer.status === 200 ? answer.total! : answer.status!
  }
  const amount = async (operator: string, value: string, more: Obj = {}): Promise<JsonValue> =>
    total('deals', '301', { propertyName: 'amount', operator, value, ...more })
  eq(
    'a range holds its own ends only where it says so',
    [
      await amount('GT', '1395'),
      await amount('LT', '1395'),
      await amount('GTE', '1395'),
      await amount('LTE', '1395'),
      await amount('BETWEEN', '1395', { highValue: '1395' }),
      ...(await each(['-5', '.5', '5E-1'], (value) => amount('GT', value))),
    ],
    [0, 0, 1, 1, 1, 1, 1, 1],
  )
  const phone = async (id: string, operator: string, more: Obj = {}): Promise<JsonValue> =>
    total('contacts', id, { propertyName: 'phone', operator, ...more })
  eq(
    'every negative operator meets an empty property',
    [
      await phone('103', 'NOT_IN', { values: ['zz'] }),
      await phone('103', 'NOT_CONTAINS_TOKEN', { value: 'zz' }),
      await phone('103', 'NOT_HAS_PROPERTY'),
      await phone('103', 'NEQ', { value: '*' }),
      await phone('101', 'NOT_HAS_PROPERTY'),
      await phone('101', 'HAS_PROPERTY', { value: null, values: null }),
    ],
    [1, 1, 1, 1, 0, 1],
  )
  const stage = { propertyName: 'lifecyclestage', operator: 'EQ', value: 'cust*' }
  eq('an option takes no wildcard', await total('contacts', '101', stage), 0)
  const deal = async (operator: string, more: Obj): Promise<JsonValue> =>
    total('contacts', '101', { propertyName: 'associations.deal', operator, ...more })
  eq(
    'a link is found by whole IDs alone',
    [
      await deal('EQ', { value: '30' }),
      await deal('EQ', { value: '+301' }),
      await deal('CONTAINS_TOKEN', { value: '301' }),
      await deal('NOT_CONTAINS_TOKEN', { value: '301' }),
      await deal('EQ', { value: '-301' }),
      await deal('IN', { values: ['301', 'abc'] }),
    ],
    [0, 1, 1, 0, 400, 400],
  )
  const said = async (sent: Obj): Promise<JsonValue> => {
    const { status, message = null } = await ask(at, '/crm/v3/objects/contacts/search', sent)
    return status === 200 ? 200 : message
  }
  const groups = (count: number, size: number): Obj => ({
    filterGroups: Array.from({ length: count }, (_, i) => ({
      filters: Array.from({ length: size }, (__, j) => ({
        ...{ propertyName: 'email', operator: 'EQ', value: `${i}-${j}` },
      })),
    })),
  })
  eq(
    'a search has so many groups and filters, and a group is an object',
    [
      await said(groups(6, 1)),
      await said(groups(1, 7)),
      await said(groups(4, 5)),
      await said({ filterGroups: [5] }),
      await said({ properties: [null] }),
      await said({ query: null }),
    ],
    [
      'too many filterGroups (count: 6, max allowed: 5)',
      'too many filters per filter group (count: 7, max allowed: 6)',
      'too many total filters across filter groups (count: 20, max allowed: 18)',
      'Invalid input JSON: Cannot deserialize a filter group',
      'Invalid input JSON: properties element',
      200,
    ],
  )
  const kite = await create(at, 'contacts', {
    ...{ lastname: 'Zorn', company: "Kite 's Dorf Yan'sen", phone: 'a\nb' },
    ...{ zz_born: '2000-01-02', zz_badge: '007' },
  })
  const id = kite.id as string
  eq(
    "an 's is dropped at the end of a word alone, and NOT outlives an OR",
    await finding(at, 'contacts', id, [
      "yan'sen kite",
      'sen kite',
      's kite',
      'zorn NOT kite OR zz',
    ]),
    ["yan'sen kite", 'sen kite', 's kite'],
  )
  eq('a code is found by its own pieces', await finding(at, 'contacts', '106', ['20-07']), [])
  eq(
    'a star crosses a line, and a day is a moment',
    [
      await phone(id, 'EQ', { value: 'a*b' }),
      await total('contacts', id, {
        ...{ propertyName: 'zz_born', operator: 'EQ', value: '946771200000' },
      }),
    ],
    [1, 1],
  )
  const badge = async (sent: string): Promise<JsonValue> =>
    idsOf(
      await ask(at, '/crm/v3/objects/contacts/batch/read', {
        ...{ idProperty: 'zz_badge', inputs: [sent] },
      }),
    ).join()
  eq('a value of its own keeps its zeros', await each(['007', '7'], badge), [id, ''])
  const inputs = ['101', '0101'].map((same) => ({ id: same, properties: {} }))
  const twice = await ask(at, '/crm/v3/objects/contacts/batch/update', { inputs })
  eq(
    'an ID with zeros is the same one, and the second change to it is left out',
    [twice.status!, idsOf(twice).join(), fault(twice)],
    [
      207,
      '101',
      {
        ids: ['0101'],
        message:
          'Multiple updates in this batch target the same object (101). ' +
          'Only the first update for an object is applied.',
      },
    ],
  )
  const put = async (path: string): Promise<JsonValue> => {
    const response = await fetch(`${at}/crm/v4/objects/${path}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    const { results = [] } = (await response.json()) as {
      results?: { associationSpec: { associationTypeId: number } }[]
    }
    return results.map((row) => row.associationSpec.associationTypeId).join()
  }
  await put('contacts/103/associations/default/deals/302')
  await put('contacts/103/associations/default/deals/301')
  const linkedTo = async (path: string): Promise<JsonValue> => {
    const { results, message = null } = await ask(at, `/crm/v4/objects/${path}`)
    const found = results as { toObjectId: number; associationTypes: Obj[] }[] | undefined
    return (
      found?.map((row) => [row.toObjectId, ...row.associationTypes.map((type) => type.typeId!)]) ??
      message
    )
  }
  eq(
    'links come by ID, named in any way, and an ID has no sign',
    await each(
      [
        'contacts/103/associations/deals',
        'contact/0101/associations/company',
        'contacts/+101/associations/deals',
      ],
      linkedTo,
    ),
    [
      [
        [301, 4],
        [302, 4],
      ],
      [[201, 1, 279]],
      'Object not found.  objectId are usually numeric.',
    ],
  )
  const product = await create(at, 'products', { name: 'Zzlamp', hs_sku: 'Q9' })
  const line = await create(at, 'line_items', { price: '1', quantity: '1' })
  const quote = await create(at, 'quotes', { hs_title: 'Zzoffer' })
  const [lineId, quoteId] = [line.id as string, quote.id as string]
  const urls = [product, line, quote].map(({ url }) => /0-\d+/.exec(url as string)?.[0] ?? null)
  eq(
    'products, line items and quotes are made, found and linked',
    [
      urls,
      Object.keys(product.properties as Obj).join(),
      Object.keys(line.properties as Obj).join(),
      Object.keys(quote.properties as Obj).join(),
      await found(at, 'products', 'q9'),
      await found(at, 'quotes', 'zzoffer'),
      ...(await each(
        [
          `contacts/101/associations/default/quotes/${quoteId}`,
          `companies/201/associations/default/quotes/${quoteId}`,
          `deals/301/associations/default/quotes/${quoteId}`,
          `deals/301/associations/default/line_items/${lineId}`,
          `line_items/${lineId}/associations/default/quotes/${quoteId}`,
        ],
        put,
      )),
    ],
    [
      ['0-7', '0-8', '0-14'],
      'createdate,hs_object_id,hs_sku,name',
      'amount,createdate,hs_object_id,price,quantity',
      'hs_createdate,hs_object_id,hs_title',
      [product.id!],
      [quoteId],
      ...['69,70', '71,72', '63,64', '19,20', '67,68'],
    ],
  )
}

// What a record keeps of a value of each type.
async function keeps(at: string): Promise<void> {
  const keep = async (kind: string, name: string, value: JsonValue): Promise<JsonValue> => {
    const inputs = [{ properties: { [name]: value } }]
    const answer = await ask(at, `/crm/v3/objects/${kind}/batch/create`, { inputs })
    if (answer.status !== 201) return answer.status!
    return (answer.results as { properties: Obj }[])[0]!.properties[name] ?? null
  }
  const days = [
    ...['-1000', '2026-01-02t03:04:05z', '2026-01-02T03:04:05.Z', '2026-01-02T03:04:05.1234Z'],
    ...['2026-01-02T23:59:60Z', '2026-01-02T24:00:00Z'],
    ...['2026-01-02T03:04:05', '2026-01-02T03:04Z', '2026-01-02T03:04:05+0200', '2026-1-2', '1.5'],
    ...['2026-01-02T25:00:00Z', ' 2026-01-02 ', '99999999999999', '8640000000000001'],
    '-99999999999999',
  ]
  eq(
    'a moment has its zone and its seconds, and lies within 1,000 years',
    await each(days, (day) => keep('deals', 'closedate', day)),
    [
      ...['1969-12-31T23:59:59Z', '2026-01-02T03:04:05Z', '2026-01-02T03:04:05Z'],
      ...['2026-01-02T03:04:05.123Z', '2026-01-02T23:59:59Z', '2026-01-03T00:00:00Z'],
      ...Array<number>(10).fill(400),
    ],
  )
  eq(
    'an empty value is not kept, a text keeps its semicolon, and an option is one',
    [
      await keep('deals', 'closedate', ''),
      await keep('deals', 'dealname', ';x'),
      await keep('contacts', 'lifecyclestage', 'customer'),
      await keep('tasks', 'hs_task_status', 'COMPLETED;DEFERRED'),
    ],
    [null, ';x', 'customer', 400],
  )
  const unread = await ask(at, '/crm/v3/objects/deals/batch/create', {
    inputs: [{ properties: 'x' }],
  })
  eq('properties are an object', unread.message, 'Invalid input JSON: Cannot deserialize an input')
  const stages = await ask(at, '/crm/v3/pipelines/contacts/contacts-lifecycle-pipeline/stages')
  const states = (stages.results as { metadata: Obj }[]).map((stage) => stage.metadata.state!)
  eq(
    'the last lifecycle stage alone is closed',
    [states.at(-1)!, states.indexOf('CLOSED')],
    ['CLOSED', states.length - 1],
  )
  const companies = await ask(at, '/crm/v3/pipelines/companies')
  eq('a company has pipelines too', companies.status, 200)
  const tasks = await ask(at, '/crm/v3/pipelines/tasks')
  const calls = await ask(at, '/crm/v3/pipelines/calls')
  eq(
    'and so has a task, though no other activity',
    [(tasks.results as Obj[] | undefined)?.map((row) => row.label!) ?? null, calls.status!],
    [['Task Pipeline'], 400],
  )
}

// The one record of an answer, or why there is none.
const oneOf = (answer: Obj): Row | null => ((answer.results ?? []) as Row[])[0] ?? null

// What HubSpot does with the values of a write beyond keeping them.
async function writes(at: string): Promise<void> {
  const send = async (kind: string, how: string, ...inputs: Obj[]): Promise<Obj> =>
    ask(at, `/crm/v3/objects/${kind}/batch/${how}`, { inputs })
  const change = async (kind: string, id: string, properties: Obj): Promise<Obj> =>
    send(kind, 'update', { id, properties })
  // What a record holds after a change, or the refusal's own message.
  const after = async (
    kind: string,
    id: string,
    properties: Obj,
    ...shown: string[]
  ): Promise<JsonValue> => {
    const answer = await change(kind, id, properties)
    if (oneOf(answer) !== null) {
      const read = await ask(at, `/crm/v3/objects/${kind}/batch/read`, {
        ...{ inputs: [{ id }], properties: shown },
      })
      return shown.map((name) => oneOf(read)!.properties[name] ?? null)
    }
    return (answer.errors as Obj[] | undefined)?.map((error) => error.message!) ?? answer.message!
  }
  const { id } = (await create(at, 'contacts', { firstname: 'Ada' })) as Row
  const set = (name: string) => async (value: string) =>
    after('contacts', id, { [name]: value }, name)

  const commas = ' Numbers cannot contain commas or multiple periods.'
  eq(
    'a number is kept as it is written, and one with commas is told so',
    await each(
      ['1.395E3', ' 5 ', '5.', '-.5', '007', '1e3', '+5', '.', '1,395', '1.2.3'],
      set('zz_size'),
    ),
    [
      ...['1.395E3', ' 5 ', '5.', '-.5', '007'].map((text) => [text]),
      ...['1e3', '+5', '.'].map((text) => [`${text} was not a valid number.`]),
      ...['1,395', '1.2.3'].map((text) => [`${text} was not a valid number.${commas}`]),
    ],
  )
  eq(
    'a day is a day, at midnight in UTC',
    await each(
      ['2026-01-02', '2026-01-02T00:00:00Z', '1767312000000', '1767323045678', '2026-02-30'],
      set('zz_born'),
    ),
    [
      ...Array<string[]>(3).fill(['2026-01-02']),
      ['1767323045678 is at 3:4:5.678 UTC, not midnight!'],
      ['2026-02-30 was not a valid long'],
    ],
  )
  eq(
    'a flag is true or false in small letters',
    await each(['true', 'TRUE', '1'], set('zz_opted_in')),
    [
      ['true'],
      ...['TRUE', '1'].map((text) => [
        `${text} was not one of the allowed options: ["true","false",""]`,
      ]),
    ],
  )
  eq(
    'checked options are kept once each, and a bad one is named alone',
    await each(
      ['CHAMPION;CHAMPION;', ';BLOCKER', ';', 'OTHER; BLOCKER', 'OTHER;NOPE;ZIP', ';NOPE'],
      set('zz_roles'),
    ),
    [
      ...['CHAMPION', 'CHAMPION;BLOCKER', 'CHAMPION;BLOCKER', 'OTHER; BLOCKER'].map((t) => [t]),
      ...Array<string[]>(2).fill([
        'NOPE was not one of the allowed options: [BLOCKER, CHAMPION, OTHER]',
      ]),
    ],
  )
  eq(
    'the space around an option goes when another is added',
    await each([' BLOCKER', ';OTHER'], set('zz_roles')),
    [[' BLOCKER'], ['BLOCKER;OTHER']],
  )
  const blank = {
    firstname: ';Zz',
    zz_roles: ';OTHER',
    lifecyclestage: '',
    phone: '',
    lastname: null,
  }
  const { createdate, hs_object_id, ...given } = ((await create(at, 'contacts', blank)) as Row)
    .properties
  eq(
    'a new record keeps what it is given alone, and is a lead',
    [
      typeof createdate,
      typeof hs_object_id,
      given.lastmodifieddate === createdate,
      given.firstname!,
      given.zz_roles!,
      given.lifecyclestage!,
      given.phone ?? null,
      given.lastname ?? null,
    ],
    ['string', 'string', true, 'Zz', 'OTHER', 'lead', null, null],
  )
  eq(
    "a first semicolon adds to a contact's text",
    await each([';b', ';b', 'd;e', ';f;g', '', ';h'], set('firstname')),
    [['Ada;b'], ['Ada;b'], ['d;e'], ['d;e;f;g'], [''], ['h']],
  )
  eq(
    'an owner is a number, and one of the account',
    await each(['abc', '999'], set('hubspot_owner_id')),
    [['abc was not a valid integer (for owner ID).'], ['999 was not a valid owner ID']],
  )
  eq(
    'an email is kept in small letters under a host that may be',
    await each(
      [
        ...[
          'Ada.L+x@Example.com',
          "o'ada/b@example.com.",
          'ada@exämple.com',
          'a@b',
          'a b@example.com',
        ],
        ...['a@example..com', 'a@-example.com', 'a@example.123', 'a@example.c', 'a,b@example.com'],
        ...['a@example.com/b', 'a@example.com?b', 'a@ex%61mple.com', 'a@exam\tple.com'],
      ],
      set('email'),
    ),
    [
      ...['ada.l+x@example.com', "o'ada/b@example.com", 'ada@xn--exmple-cua.com'].map((t) => [t]),
      ...[
        ...['a@b', 'a b@example.com', 'a@example..com', 'a@-example.com', 'a@example.123'],
        ...['a@example.c', 'a,b@example.com', 'a@example.com/b', 'a@example.com?b'],
        ...['a@ex%61mple.com', 'a@exam\tple.com'],
      ].map((text) => [`Email address ${text} is invalid`]),
    ],
  )
  const firm = (await create(at, 'companies', {
    website: 'https://www.zz-one.example.com/a',
  })) as Row
  const stage = (kind: string, of: string) => async (value: string) =>
    after(kind, of, { lifecyclestage: value }, 'lifecyclestage')
  const steps = ['customer', 'lead', '', 'lead', 'other', 'customer']
  const forward = ['customer', 'customer', '', 'lead', 'other', 'other'].map((name) => [name])
  eq(
    'a lifecycle stage only moves on, from an empty one to any',
    [await each(steps, stage('contacts', id)), await each(steps, stage('companies', firm.id))],
    [forward, forward],
  )
  eq(
    "a company's unknown stage changes nothing, and a contact's is refused",
    [
      await stage('companies', firm.id)('nope'),
      (await change('contacts', id, { lifecyclestage: 'nope' })).status!,
    ],
    [['other'], 400],
  )
  const named = (await create(at, 'companies', { domain: 'zz-two.example.com' })) as Row
  eq(
    'a new company is a lead, and takes its domain and its website from each other',
    [firm, named].map(({ properties: p }) => [p.domain!, p.website!, p.lifecyclestage!]),
    [
      ['zz-one.example.com', 'https://www.zz-one.example.com/a', 'lead'],
      ['zz-two.example.com', 'zz-two.example.com', 'lead'],
    ],
  )

  const deal = (await create(at, 'deals', { dealname: 'Zz', dealstage: 'contractsent' })) as Row
  const old = '2020-01-01T00:00:00Z'
  const moved = async (sent: Obj): Promise<JsonValue> => {
    const said = await after('deals', deal.id, sent, 'pipeline', 'dealstage', 'closedate')
    // The time of the write itself is any but the one stated here.
    const [pipeline, held, closed] = said as string[]
    return [
      pipeline!,
      held ?? null,
      closed === undefined || closed === null || closed === '' || closed === old
        ? (closed ?? null)
        : 'now',
    ]
  }
  eq(
    'a deal is in the pipeline of its stage, and closes when it is moved to a closed one',
    [
      deal.properties.pipeline!,
      await moved({ pipeline: 'nope' }),
      await moved({ pipeline: 'nope', dealstage: 'closedwon' }),
      await moved({ dealstage: 'closedwon' }),
      await moved({ dealstage: 'contractsent' }),
      await moved({ dealstage: 'closedlost', closedate: old }),
      await moved({ dealstage: 'closedlost' }),
      await moved({ dealstage: '' }),
      await moved({ pipeline: '' }),
      await moved({ dealstage: 'closedwon' }),
    ],
    [
      'default',
      ['default', 'contractsent', null],
      ['Pipeline nope does not contain stage closedwon', null, null],
      ['default', 'closedwon', 'now'],
      ['default', 'contractsent', 'now'],
      ['default', 'closedlost', old],
      ['default', 'closedlost', old],
      ['default', '', old],
      ['default', '', old],
      ['default', 'closedwon', 'now'],
    ],
  )
  const loose = (await create(at, 'deals', { dealname: 'Zz', pipeline: 'nope' })) as Row
  const waiting = (await create(at, 'deals', { dealname: 'Zz', pipeline: 'default' })) as Row
  const chosen = await after('deals', waiting.id, { pipeline: 'nope' }, 'pipeline')
  eq(
    'a new deal without a stage has no pipeline, and keeps any it is given later',
    [...[loose, waiting].map((row) => row.properties.pipeline ?? null), chosen],
    [null, null, ['nope']],
  )
  const twin = { id: 'zz', label: 'Zz', stages: [{ id: 'contractsent' }, { id: 'zz-new' }] }
  await ask(at, '/_world/rows', { settings: [{ kind: 'pipelines/deals', id: 'zz', data: twin }] })
  const lane = (await create(at, 'deals', { dealname: 'Zz', dealstage: 'zz-new' })) as Row
  eq(
    'a stage two pipelines have leaves a deal in its own',
    [
      lane.properties.pipeline!,
      await after('deals', lane.id, { dealstage: 'contractsent' }, 'pipeline'),
      await after('deals', lane.id, { dealstage: 'closedwon' }, 'pipeline'),
      await after('deals', lane.id, { dealstage: 'contractsent', pipeline: 'zz' }, 'pipeline'),
    ],
    ['zz', ['zz'], ['default'], ['zz']],
  )
  const alike = [true, false].map((isClosed, i) => ({
    ...{ kind: 'pipelines/deals', id: `zz-${i}` },
    data: { id: `zz-${i}`, label: 'Zz', stages: [{ id: 'zz-alike', metadata: { isClosed } }] },
  }))
  await ask(at, '/_world/rows', { settings: alike })
  eq(
    'a stage two pipelines have closes a deal only where it is a closed one',
    await each(['zz-0', 'zz-1'], async (pipeline) => {
      const row = (await create(at, 'deals', { pipeline, dealstage: 'zz-alike' })) as Row
      const moved = { pipeline: 'zz-0', dealstage: 'zz-alike' }
      const held = await after('deals', row.id, moved, 'pipeline', 'closedate')
      const [now, closed] = held as JsonValue[]
      return [row.properties.closedate !== undefined, now!, closed !== null]
    }),
    [
      [true, 'zz-0', true],
      [false, 'zz-0', true],
    ],
  )
  await ask(at, '/_world/rows', {
    settings: alike.map((row) => ({ ...row, kind: 'pipelines/tickets' })),
  })
  const shut = { subject: 'Zz', hs_pipeline: 'zz-0', hs_pipeline_stage: 'zz-alike' }
  const reopened = (await create(at, 'tickets', shut)) as Row
  eq(
    'and a ticket that leaves for the other one is open again',
    [
      typeof reopened.properties.closed_date,
      await after('tickets', reopened.id, { ...shut, hs_pipeline: 'zz-1' }, 'closed_date'),
    ],
    ['string', ['']],
  )
  const ticket = (await create(at, 'tickets', { subject: 'Zz', hs_pipeline_stage: '4' })) as Row
  const handled = async (sent: Obj): Promise<JsonValue> =>
    after('tickets', ticket.id, sent, 'hs_pipeline', 'hs_pipeline_stage', 'closed_date')
  eq(
    'a ticket is closed with its stage, opened again with another, and never without one',
    [
      typeof ticket.properties.closed_date,
      await handled({ hs_pipeline_stage: '1' }),
      await handled({ hs_pipeline: '9' }),
      await handled({ hs_pipeline: '' }),
      await handled({ hs_pipeline_stage: '' }),
    ],
    [
      'string',
      ...Array<JsonValue>(3).fill(['0', '1', '']),
      'Cannot update object with type: TICKET. ' +
        'The following required properties were cleared: [hs_pipeline_stage]',
    ],
  )
  const task = (await create(at, 'tasks', { hs_task_subject: 'Zz', hs_timestamp: old })) as Row
  eq(
    'a task is to do and of no priority, and keeps its time through a null',
    [
      task.properties.hs_task_type!,
      task.properties.hs_task_priority!,
      await after('tasks', task.id, { hs_timestamp: null }, 'hs_timestamp'),
      await after('tasks', task.id, { hs_timestamp: '' }),
    ],
    [
      ...['TODO', 'NONE', [old]],
      'Cannot update object with type: TASK. ' +
        'The following required properties were cleared: [hs_timestamp]',
    ],
  )

  const dated = async (kind: string, more: Obj): Promise<JsonValue> => {
    const row = (await create(at, kind, { ...more, createdate: '2020-01-01' })) as Row
    const later = oneOf(await change(kind, row.id, { createdate: '2020-02-01' }))
    const none = oneOf(await change(kind, row.id, { createdate: '' }))
    return [row, later, none].map((r) => [r!.createdAt, r!.properties.createdate!])
  }
  const own = [
    ...[old, '2020-02-01T00:00:00Z'].map((day) => [day, day]),
    ['1970-01-01T00:00:00Z', ''],
  ]
  eq(
    'a deal, a ticket, a product and a line item take a time of creation of their own',
    [
      await dated('deals', {}),
      await dated('tickets', { hs_pipeline_stage: '1' }),
      await dated('products', {}),
      await dated('line_items', {}),
    ],
    [own, own, own, own],
  )
  const line = (await create(at, 'line_items', { price: '10', quantity: '2', amount: '' })) as Row
  const cost = async (sent: Obj): Promise<JsonValue> => after('line_items', line.id, sent, 'amount')
  eq(
    "a line item's amount is its price as many times",
    [
      line.properties.amount!,
      await cost({ quantity: '3' }),
      await cost({ price: '' }),
      await cost({ amount: '5' }),
    ],
    ['20.00', ['30.00'], ['0.00'], ['"amount" is a read only property; its value cannot be set.']],
  )
  const numbered = await send('contacts', 'create', { properties: { hs_object_id: '5' } })
  eq(
    'an ID sent with a new record is not its ID',
    [numbered.status!, oneOf(numbered)?.id === '5'],
    [201, false],
  )

  const about = async (inputs: Obj[]): Promise<JsonValue> => {
    const answer = await send('contacts', 'create', ...inputs)
    return [answer.status!, fault(answer)]
  }
  const pair = ['zz-pair@example.com', 'ZZ-pair@example.com'].map((email) => ({
    properties: { email },
  }))
  const traced = pair.map((input, i) => ({ ...input, objectWriteTraceId: `t${i}` }))
  const free = { properties: { firstname: 'Zz' }, objectWriteTraceId: 't2' }
  eq(
    'two new contacts of one email are both refused',
    [await about(pair), await about([...traced, free])],
    [
      [409, 'Contact already exists'],
      [207, { objectWriteTraceId: ['t0', 't1'], message: 'Contact already exists' }],
    ],
  )
  const other = (await create(at, 'contacts', { firstname: 'Bea' })) as Row
  const both = await send(
    'contacts',
    'update',
    ...[id, other.id].map((of, i) => ({ id: of, properties: pair[i]!.properties })),
  )
  eq(
    'nor do two contacts change to one email',
    [both.status!, (both.errors as Obj[]).map((error) => [error.code!, error.message!])],
    [
      400,
      [
        [
          'CONFLICTING_UNIQUE_VALUE',
          'Values for property "email" must be unique. ' +
            'Given 2 updates with value "zz-pair@example.com".',
        ],
      ],
    ],
  )
  const gone = await send(
    'contacts',
    'update',
    { id: '1', properties: { nope: '1' } },
    { id: other.id, properties: { firstname: 'Cy' } },
  )
  eq(
    'values of a record that is not there are not looked at',
    [gone.status!, oneOf(gone)?.properties.firstname ?? null],
    [207, 'Cy'],
  )
  const many = await send(
    'contacts',
    'update',
    { id: other.id, properties: { closedate: 'abc' } },
    { id, properties: { nope: '1' } },
  )
  const detail = /\[(\{.*?\}),/.exec(many.message as string)?.[1] ?? ''
  eq(
    "a refused change of contacts names every record's bad values, in few words",
    [(many.errors as Obj[]).map((error) => error.message!), detail],
    [
      ['abc was not a valid long', 'Property "nope" does not exist'],
      '{"isValid":false,"message":"abc was not a valid long","error":"INVALID_LONG",' +
        '"name":"closedate","details":[]}',
    ],
  )
  eq(
    'the name of a property has no capitals, and may have spaces around it',
    [
      (await change('contacts', other.id, { FIRST: 'a' })).message!,
      await after('contacts', other.id, { ' firstname ': 'Di' }, 'firstname'),
    ],
    [
      'Invalid input JSON: Names for properties should be lowercase and have less than 100 ' +
        'characters. Invalid names: [FIRST]',
      ['Di'],
    ],
  )
  const mixed = [
    { id, properties: { phone: '1', lastname: null } },
    { id: other.id, properties: { firstname: 'Bea' } },
  ]
  const listed = (answer: Obj): string[] =>
    (answer.results as Row[]).map((row) =>
      Object.keys(row.properties)
        .filter((name) => !/^(createdate|hs_createdate|\w*modifieddate|hs_object_id)$/.test(name))
        .sort()
        .join(),
    )
  eq(
    'a change answers what its batch sent and what goes with that, never an unset value',
    [
      listed(await send('contacts', 'update', ...mixed)),
      listed(await send('contacts', 'update', { id: other.id, properties: { closedate: old } })),
      listed(await change('contacts', other.id, { zz_opted_in: 'true' })),
      listed(await change('companies', firm.id, { website: null })),
      listed(await change('deals', deal.id, { dealname: 'Zz' })),
      listed(await change('tasks', task.id, { hs_task_status: 'COMPLETED' })),
      listed(await change('notes', '501', { hs_note_body: 'Zz' })),
    ],
    [
      ['email,firstname,lifecyclestage,phone', 'firstname,lifecyclestage'],
      ['closedate,lifecyclestage'],
      ['closedate,lifecyclestage,zz_opted_in'],
      ['domain,lifecyclestage'],
      ['closedate,dealname,dealstage,pipeline'],
      ['hs_task_status,hs_task_type,hs_timestamp'],
      ['hs_note_body'],
    ],
  )
  const sizes = ['9', '1E3', '.5', '5.', ' 7 ', '100']
  await send(
    'contacts',
    'create',
    ...sizes.map((size) => ({ properties: { zz_size: size, firstname: 'Zzsize' } })),
  )
  const ordered = await ask(at, '/crm/v3/objects/contacts/search', {
    ...{ filters: [{ propertyName: 'firstname', operator: 'EQ', value: 'Zzsize' }] },
    ...{ sorts: ['zz_size'], properties: ['zz_size'] },
  })
  eq(
    'numbers sort as numbers, however they are written',
    (ordered.results as Row[]).map((row) => row.properties.zz_size!),
    ['.5', '5.', ' 7 ', '9', '100', '1E3'],
  )
  const hollow = (await create(at, 'contacts', {
    firstname: ';',
    zz_roles: ';',
    hs_object_id: '',
  })) as Row
  const plain = (await create(at, 'companies', { name: 'Zz' })) as Row
  eq(
    'a semicolon alone adds nothing, and a company changed has no domain worked out',
    [
      hollow.properties.firstname ?? null,
      hollow.properties.zz_roles ?? null,
      await after('contacts', hollow.id, { zz_roles: ';' }, 'zz_roles'),
      await after('companies', plain.id, { website: 'https://zz-five.example.com' }, 'website'),
      (await ask(at, '/crm/v3/objects/companies/batch/read', {
        ...{ inputs: [{ id: plain.id }], properties: ['domain'] },
      }).then(oneOf))!.properties.domain ?? null,
    ],
    [null, null, [null], ['https://zz-five.example.com'], null],
  )
  const long = 'z'.repeat(101)
  eq(
    'a name of over 100 letters is refused',
    (await change('contacts', other.id, { [long]: 'a' })).message!,
    'Invalid input JSON: Names for properties should be lowercase and have less than 100 ' +
      `characters. Invalid names: [${long}]`,
  )
  const marked = (properties: Obj[]): Obj[] =>
    [id, other.id].map((of, i) => ({
      id: of,
      properties: properties[i]!,
      objectWriteTraceId: `t${i}`,
    }))
  eq(
    'a trace saves no contact of a batch that is refused',
    [
      (await send('contacts', 'update', ...marked([{ nope: '1' }, { firstname: 'Ed' }]))).status!,
      (await send('contacts', 'update', ...marked(pair.map((input) => input.properties)))).status!,
    ],
    [400, 400],
  )
  const world = {
    ...{ kind: 'contacts', id: '990', properties: { firstname: 5 } },
    ...{ createdAt: old, updatedAt: old },
  }
  await ask(at, '/_world/rows', { records: [world] })
  eq(
    'a number a world states is text to a write',
    await after('contacts', '990', { firstname: ';a' }, 'firstname'),
    ['5;a'],
  )
  const huge = (await create(at, 'line_items', { price: '1E30', quantity: '1' })) as Row
  eq('an amount too large to write out is left out', huge.properties.amount ?? null, null)
  eq(
    'a list or an object is no value',
    [
      (await change('contacts', other.id, { firstname: ['a'] })).message!,
      (await change('contacts', other.id, { firstname: {} })).message!,
    ],
    ['Array', 'Object'].map(
      (kind) =>
        `Invalid input JSON: Cannot deserialize value of type  from ${kind} value ` +
        `(token \`JsonToken.START_${kind.toUpperCase()}\`)`,
    ),
  )
  eq(
    'bad values are named in the order they were sent',
    await after('contacts', other.id, { nope: '1', closedate: 'abc' }),
    ['Property "nope" does not exist', 'abc was not a valid long'],
  )
  const empty = await ask(at, '/crm/v3/objects/contacts/batch/update', { inputs: [null] })
  eq(
    "a null input is HubSpot's own failure",
    [empty.status!, empty.message!],
    [500, 'internal error'],
  )

  const { portalId } = await ask(at, '/account-info/v3/details')
  const offer = (await create(at, 'quotes', { hs_title: 'Zz' })) as Row
  const failed = (end: string, why: string): string =>
    `Quote with 'portalId' of ${portalId as number}${end} validation. ` +
    `Please correct the errors and then re-submit : ${why}`
  const undated = (end: string): string =>
    failed(
      end,
      "Invalid value provided for 'hs_expiration_date'. Error: (INVALID_LONG)  " +
        `abc was not a valid long. Portal ${portalId as number}, object type 0-14`,
    )
  const untitled = failed(
    ' failed create',
    "Required property 'hs_title' is empty or missing quote with 'hs_status' of '<NONE>' " +
      "and 'hs_template_type' of '<NONE>'.",
  )
  const update = ` and 'quoteId' of ${offer.id} failed update`
  const quoted = async (properties: Obj): Promise<JsonValue> =>
    (await send('quotes', 'create', { properties })).message!
  eq(
    'a quote is refused in words of its own, and needs a title',
    [
      await quoted({ hs_title: 'Zz', hs_expiration_date: 'abc' }),
      await quoted({}),
      await quoted({ hs_expiration_date: 'abc' }),
      (await change('quotes', offer.id, { hs_expiration_date: 'abc' })).message!,
      (await change('quotes', offer.id, { hs_title: '' })).message!,
    ],
    [
      `${undated(' failed create')}: ${undated(' failed create')}`,
      `${untitled}: ${untitled}`,
      `There are 2 validation errors found, including: ${undated(' failed create')} (2 errors)\n` +
        `  1. ${undated(' failed create')}\n  2. ${untitled}`,
      `${undated(update)}: ${undated(update)}`,
      'Cannot update object with type: QUOTE. ' +
        'The following required properties were cleared: [hs_title]',
    ],
  )
}

// Links and pages of them as the real HubSpot answers them.
async function links(at: string): Promise<void> {
  const put = async (path: string): Promise<Obj> => {
    const response = await fetch(`${at}/crm/v4/objects/${path}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    return { ...((await response.json()) as Obj), status: response.status }
  }
  const self = await put('contacts/102/associations/default/contacts/0102')
  eq(
    'a record is not linked to itself',
    [self.status!, self.context!],
    [
      400,
      {
        OBJECT_ASSOCIATED_TO_ITSELF: ['Object 102 cannot be associated to itself (102)'],
        toObjectId: ['102'],
        fromObjectId: ['102'],
      },
    ],
  )
  const product = (await create(at, 'products', { name: 'Zz' })) as Row
  const sold = await put(`products/${product.id}/associations/default/deals/301`)
  eq(
    'a product is linked to a deal',
    ((sold.results ?? []) as { associationSpec: Obj }[])
      .map((row) => row.associationSpec.associationTypeId as number)
      .sort(),
    [630, 631],
  )
  const firms = (await Promise.all(
    ['Zz a', 'Zz b'].map(async (name) => create(at, 'companies', { name })),
  )) as Row[]
  const [low, high] = firms.map((row) => row.id).sort((a, b) => Number(a) - Number(b))
  const { id } = (await create(at, 'contacts', { firstname: 'Eve' })) as Row
  for (const firm of [high!, low!])
    await put(`contacts/${id}/associations/default/companies/${firm}`)
  const path = `/crm/v4/objects/contacts/${id}/associations/companies`
  const paged = await ask(at, `${path}?limit=1`)
  eq('a page of links names the next one', (paged.paging as { next: Obj }).next, {
    after: low!,
    link: `https://api.hubapi.com${path}?limit=1&after=${low!}`,
  })
  const listed = await ask(
    at,
    `/crm/v3/objects/contacts?limit=1&after=${id}&associations=companies`,
  )
  const { companies } = (listed.results as { associations: Obj }[])[0]!.associations
  eq('a list names the primary company, then all by ID', (companies as Obj).results!, [
    { id: high!, type: 'contact_to_company' },
    { id: low!, type: 'contact_to_company_unlabeled' },
    { id: high!, type: 'contact_to_company_unlabeled' },
  ])
  const owners = async (query: string): Promise<JsonValue> => {
    const answer = await ask(at, `/crm/v3/owners?${query}`)
    return answer.message ?? (answer.results as Obj[]).length
  }
  eq(
    'a page of owners holds 1 to 500',
    await each(['limit=500', 'limit=0', 'limit=-1', 'limit=501', 'limit=x', 'after=x'], owners),
    [
      ...[3, 'Limit must be positive.', 'Limit must be positive.', 'Maximum limit is 500'],
      ...['Unable to parse value for query parameter: limit', 'Invalid paging token provided.'],
    ],
  )
}

// What a batch answers of each of its records, one by one.
async function batches(at: string): Promise<void> {
  const send = async (kind: string, how: string, ...inputs: Obj[]): Promise<Obj> =>
    ask(at, `/crm/v3/objects/${kind}/batch/${how}`, { inputs })
  const change = async (kind: string, id: string, properties: Obj): Promise<Obj> =>
    send(kind, 'update', { id, properties })
  const stage = { dealstage: 'contractsent' }
  const good = (await create(at, 'deals', { dealname: 'Zz good', ...stage })) as Row
  const poor = (await create(at, 'deals', { dealname: 'Zz poor', ...stage })) as Row
  const traced = await send(
    'deals',
    'update',
    { id: good.id, objectWriteTraceId: 't0', properties: { amount: '5' } },
    { id: poor.id, objectWriteTraceId: 't1', properties: { dealname: 'no', nope: '1' } },
  )
  const read = await send('deals', 'read', { id: poor.id })
  eq(
    'a traced change that is refused leaves the others made, and its record as it was',
    [
      traced.status!,
      (traced.errors as Obj[]).map((error) => (error.context as Obj).objectWriteTraceId!),
      (traced.results as Obj[]).map((row) => [row.id!, row.objectWriteTraceId!]),
      Object.keys(oneOf(traced)!.properties).join(),
      oneOf(read)!.properties.dealname!,
    ],
    [
      ...[207, [['t1']], [[good.id, 't0']]],
      'amount,createdate,dealstage,hs_lastmodifieddate,hs_object_id,pipeline',
      'Zz poor',
    ],
  )
  eq(
    'one ID twice in a batch is refused',
    (await send('deals', 'update', { id: good.id }, { id: good.id })).message,
    `Duplicate IDs found in batch input: [${good.id}]. IDs must be unique`,
  )
  const seeded = (await change('deals', '302', { description: 'Zz' })) as Obj
  check(
    'a change moves the time of the last one',
    (seeded.results as Obj[])[0]!.updatedAt !== '2026-06-06T15:00:00.000Z',
  )
  const hundred = Array.from({ length: 100 }, () => ({ properties: { dealname: 'Zz hundred' } }))
  eq(
    'a batch holds a hundred records',
    [
      (await send('deals', 'create', ...hundred)).status!,
      (await send('deals', 'create', ...hundred, {})).status!,
    ],
    [201, 400],
  )
  const page = await ask(at, '/crm/v3/objects/deals/search', { query: 'hundred', limit: 100 })
  const last = idsOf(await ask(at, '/crm/v3/objects/deals?limit=100')).at(-3)!
  const list = await ask(at, `/crm/v3/objects/deals?limit=100&after=${last}`)
  const exact = idsOf(list).length
  eq(
    'a page that ends with the last record names no next one',
    [
      ...[idsOf(page).length, page.paging ?? null],
      (await ask(at, `/crm/v3/objects/deals?limit=${exact}&after=${last}`)).paging ?? null,
    ],
    [100, null, null],
  )
  const off = { price: '10', quantity: '2', hs_discount_percentage: '10' }
  const line = (await create(at, 'line_items', off)) as Row
  const firm = (await create(at, 'companies', {
    ...{ name: 'Zz', domain: 'zz-own.example.com', website: 'https://b.example.com' },
  })) as Row
  const task = (await create(at, 'tasks', { hs_task_subject: 'Zz' })) as Row
  eq(
    'an amount is not worked out after a discount, a domain sent is kept, and a task is not started',
    [
      line.properties.amount ?? null,
      firm.properties.domain!,
      task.properties.hs_task_status!,
      await found(at, 'companies', 'zz-own.example.com'),
    ],
    [null, 'zz-own.example.com', 'NOT_STARTED', [firm.id]],
  )
  const names = async (kind: string, id: string, properties: Obj): Promise<string> =>
    Object.keys(oneOf(await change(kind, id, properties))!.properties)
      .filter((name) => !/date$|^hs_object_id$/.test(name))
      .join()
  const plan = (await create(at, 'products', { name: 'Zz' })) as Row
  eq(
    'each type answers what goes with a change, and nothing for a change of nothing',
    [
      await names('tickets', '401', { subject: 'Zz' }),
      await names('tasks', task.id, { hs_task_subject: 'Zz' }),
      await names('companies', firm.id, { name: 'Zz' }),
      await names('companies', firm.id, { domain: 'zz-own.example.com' }),
      await names('deals', good.id, { dealname: 'Zz' }),
      await names('line_items', line.id, { price: '11' }),
      await names('products', plan.id, { name: null }),
    ],
    [
      'hs_pipeline,hs_pipeline_stage,subject',
      'hs_task_subject',
      ...['domain,lifecyclestage,name', 'domain,lifecyclestage,name'],
      'amount,dealname,dealstage,pipeline',
      'price,quantity',
      '',
    ],
  )
  const note = (await create(at, 'notes', { hs_note_body: 'Zz' })) as Row
  eq(
    'a ticket needs a pipeline there is, and a note its time',
    [
      (await change('tickets', '401', { hs_pipeline: 'nope', hs_pipeline_stage: '1' })).status!,
      (await change('notes', note.id, { hs_timestamp: '' })).message!,
    ],
    [
      400,
      'Cannot update object with type: NOTE. ' +
        'The following required properties were cleared: [hs_timestamp]',
    ],
  )
  const types = async (from: string, id: string, to: string, toId: string): Promise<JsonValue> => {
    await fetch(`${at}/crm/v4/objects/${from}/${id}/associations/default/${to}/${toId}`, {
      ...{ method: 'PUT', headers: { authorization: `Bearer ${TOKEN}` } },
    })
    const both = [`${from}/${id}/associations/${to}`, `${to}/${toId}/associations/${from}`]
    return each(both, async (path) => {
      const { results } = await ask(at, `/crm/v4/objects/${path}`)
      const [row] = results as { associationTypes: { typeId: number; label: string | null }[] }[]
      return row!.associationTypes.map(({ typeId, label }) => `${typeId} ${label ?? '-'}`).join()
    })
  }
  const ticket = (await create(at, 'tickets', { subject: 'Zz', hs_pipeline_stage: '1' })) as Row
  eq(
    'the first company of a deal and of a ticket is its primary one, from both ends',
    [
      await types('deals', good.id, 'companies', firm.id),
      await types('tickets', ticket.id, 'companies', firm.id),
    ],
    [
      ['5 Primary,341 -', '6 Deal with Primary Company,342 -'],
      ['26 Primary,339 -', '25 Ticket with Primary Company,340 -'],
    ],
  )
  const wrong = await fetch(`${at}/crm/v3/owners`, { headers: { authorization: 'Bearer x' } })
  eq(
    'another token is refused',
    [wrong.status, ((await wrong.json()) as Obj).category!],
    [401, 'INVALID_AUTHENTICATION'],
  )
}

// A world may state a number or a flag where HubSpot keeps its text, and leave one unset.
async function stated(at: string): Promise<void> {
  const day = '2026-06-21T15:00:00.000Z'
  const when = { createdAt: day, updatedAt: day }
  const sizes = ['5', 1e21, '-1', 1e-7, 'abc', null, '40']
  // Records that hold every value HubSpot answers whatever was sent.
  const [closedate, staged] = [day, { hs_pipeline: '0', hs_pipeline_stage: '1' }]
  const full: [string, string, Obj, Obj][] = [
    ['contacts', '7021', { closedate, hs_pipeline: '0', lifecyclestage: 'lead' }, { phone: '1' }],
    ['companies', '7022', { closedate, hs_pipeline: '0', domain: 'zz.example.com' }, { name: 'Z' }],
    ['deals', '7023', { closedate, amount: '1', pipeline: 'default' }, { dealname: 'Z' }],
    ['tickets', '7024', { closed_date: day, ...staged }, { subject: 'Z' }],
    ['tasks', '7025', { hs_task_status: 'NOT_STARTED', ...staged }, { hs_task_body: 'Z' }],
  ]
  await ask(at, '/_world/rows', {
    settings: [
      { kind: 'owners', id: '88', data: { id: 88, email: 'zz-owner@example.com' } },
      ...['contacts', 'companies', 'tasks'].map((kind) => plain(kind, 'hs_pipeline')),
      plain('companies', 'closedate', { type: 'datetime' }),
      plain('tickets', 'hs_ticket_id'),
      plain('tasks', 'hs_pipeline_stage'),
    ],
    records: [
      { kind: 'deals', id: '7001', properties: { amount: 7100, dealname: 7 }, ...when },
      ...full.map(([kind, id, properties]) => ({ kind, id, properties, ...when })),
      {
        ...{ kind: 'contacts', id: '7031', ...when },
        properties: { company: 'Zzhuge', zz_size: '7' },
      },
      {
        ...{ kind: 'contacts', id: '7032', ...when },
        properties: { company: 'Zzvast', zz_size: '1E400' },
      },
      ...['1782864000000', '2026-06-01T00:00:00Z', '2026-06-15', null].map((closed, i) => ({
        ...{ kind: 'contacts', id: `${7041 + i}`, ...when },
        properties: { company: 'Zzdays', closedate: closed },
      })),
      {
        ...{ kind: 'contacts', id: '7002', ...when },
        properties: {
          ...{ firstname: 7200, lastname: null, zz_opted_in: true, company: true },
          email: 'Zz@Bücher.example',
        },
      },
      ...sizes.map((size, i) => ({
        ...{ kind: 'contacts', id: `${7010 + i}`, ...when },
        properties: { company: 'Zzsizes', zz_size: size },
      })),
    ],
  })
  const contacts = '/crm/v3/objects/contacts'
  const deals = await ask(at, '/crm/v3/objects/deals/search', {
    filters: [{ propertyName: 'amount', operator: 'EQ', value: '7100' }],
  })
  const named = await found(at, 'contacts', '7200')
  const sent = await ask(at, `${contacts}/batch/update`, {
    inputs: [{ id: '7002', properties: { firstname: 'Zz', hubspot_owner_id: '88' } }],
  })
  const flags = await ask(at, `${contacts}/batch/read`, {
    ...{ inputs: ['7002'], properties: ['zz_opted_in', 'company'] },
  })
  eq(
    'what a world states is read as text, and a value it leaves unset is not answered',
    [
      ...[oneOf(deals)!.properties.amount!, named, oneOf(flags)!.properties.zz_opted_in!],
      Object.keys(oneOf(sent)!.properties).join(),
    ],
    [
      ...['7100', ['7002'], 'true'],
      'createdate,email,firstname,hs_object_id,hubspot_owner_id,lastmodifieddate',
    ],
  )
  const answers: string[] = []
  for (const [kind, id, , properties] of full) {
    const answer = await ask(at, `/crm/v3/objects/${kind}/batch/update`, {
      inputs: [{ id, properties }],
    })
    const own = /^(createdate|hs_createdate|\w*modifieddate|hs_object_id)$/
    answers.push(
      Object.keys(oneOf(answer)!.properties)
        .filter((name) => !own.test(name))
        .join(),
    )
  }
  eq('each type answers some values whatever was sent', answers, [
    'closedate,hs_pipeline,lifecyclestage,phone',
    'closedate,domain,hs_pipeline,name',
    'amount,closedate,dealname,pipeline',
    'closed_date,hs_pipeline,hs_pipeline_stage,hs_ticket_id,subject',
    'hs_pipeline,hs_pipeline_stage,hs_task_body',
  ])
  const owner = await ask(at, '/crm/v3/owners?email=zz-owner@example.com')
  eq("an owner's ID is text too", idsOf(owner), ['88'])
  // An ID sent with a new contact makes it no owner of the email.
  const twin = await ask(at, `${contacts}/batch/create`, {
    inputs: [{ id: '7002', properties: { email: 'zz@bücher.example' } }],
  })
  const by = await ask(at, `${contacts}/batch/read`, {
    ...{ idProperty: 'email', inputs: ['ZZ@xn--bcher-kva.example'] },
  })
  eq(
    'an email a world gives is one with its other spellings',
    [twin.message!, idsOf(by)],
    ['Contact already exists. Existing ID: 7002', ['7002']],
  )
  eq(
    'numbers sort by what they are, no value lowest, and what is no number does not disturb them',
    await Promise.all(
      ['zz_size', '-zz_size'].map(async (sort) =>
        (await found(at, 'contacts', 'Zzsizes', { sorts: [sort] })).filter((id) => id !== '7014'),
      ),
    ),
    [
      ['7015', '7012', '7013', '7010', '7016', '7011'],
      ['7011', '7016', '7010', '7013', '7012', '7015'],
    ],
  )
  const huge = async (operator: string, more: Obj, query = 'Zzhuge'): Promise<JsonValue> => {
    const answer = await ask(at, `${contacts}/search`, {
      ...{ query, filters: [{ propertyName: 'zz_size', operator, ...more }] },
    })
    return answer.status === 200 ? idsOf(answer).join() : answer.status!
  }
  eq(
    'a filter finds a number a world states, however JavaScript writes it',
    [
      await huge('EQ', { value: '0.0000001' }, 'Zzsizes'),
      await huge('EQ', { value: '1E21' }, 'Zzsizes'),
    ],
    ['7013', '7011'],
  )
  const big = { value: '1E400' }
  eq(
    'a number too large to hold is only the end of a range',
    [
      await Promise.all(['EQ', 'NEQ', 'CONTAINS_TOKEN'].map(async (name) => huge(name, big))),
      await huge('IN', { values: ['5', '1E400'] }),
      await Promise.all(['LT', 'LTE', 'GT', 'GTE'].map(async (name) => huge(name, big))),
      await huge('BETWEEN', { value: '-1E400', highValue: '1E400' }),
      await huge('EQ', { value: '1E308' }),
      await huge('GTE', big, 'Zzvast'),
    ],
    [[400, 400, 400], 400, ['7031', '7031', '', ''], '7031', '', '7032'],
  )
  eq(
    'days sort by when they are, however a world writes them',
    await found(at, 'contacts', 'Zzdays', { sorts: ['closedate'] }),
    ['7044', '7042', '7043', '7041'],
  )
  const long = `${'1'.repeat(300_000)}x`
  const start = performance.now()
  const slow = await ask(at, `${contacts}/batch/update`, {
    inputs: [{ id: '7031', properties: { zz_size: long } }],
  })
  // Read once it takes milliseconds, and half a minute if each digit is tried again.
  eq(
    'a long value that is no number is refused at once',
    [slow.status!, performance.now() - start < 5000],
    [400, true],
  )
}

// A stored record that is no JSON is the world's fault, never the request's.
async function broken(at: string): Promise<void> {
  const day = '2026-06-21T15:00:00.000Z'
  const row = { kind: 'deals', id: '777', properties: 'nope', createdAt: day, updatedAt: day }
  const { status } = await ask(at, '/_world/rows', { records: [row] })
  const search = await ask(at, '/crm/v3/objects/deals/search', {})
  eq('a broken record is no bad request', [status!, search.status!], [200, 500])
}

const root = fixtureRoot()
const sim = await simOf(serving('hubspot', '--fixture-root', root))
try {
  await text(sim.endpoint)
  await numbers(sim.endpoint)
  await phones(sim.endpoint)
  await activities(sim.endpoint)
  await portal(sim.endpoint)
  await made(sim.endpoint)
  await lists(sim.endpoint)
  await searches(sim.endpoint)
  await filters(sim.endpoint)
  await bodies(sim.endpoint)
  await names(sim.endpoint)
  await values(sim.endpoint)
  await words(sim.endpoint)
  await linked(sim.endpoint)
  await kept(sim.endpoint)
  await edges(sim.endpoint)
  await keeps(sim.endpoint)
  await writes(sim.endpoint)
  await links(sim.endpoint)
  await batches(sim.endpoint)
  await stated(sim.endpoint)
  await broken(sim.endpoint)
  passed('hubspot')
} finally {
  sim.child.kill()
  rmSync(root, { recursive: true, force: true })
}
