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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { ANNOUNCE_RE } from '../kit/typescript/announce.ts'
import type { JsonValue } from '../kit/typescript/types.ts'
import { TOKEN } from './config.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const INTEG = join(HERE, '..', '..')

type Obj = Record<string, JsonValue>

interface Stored {
  kind: string
  id: string
  properties: Record<string, string>
  createdAt: string
  updatedAt: string
}

interface Seed {
  records: Stored[]
}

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

let checks = 0

function check(name: string, ok: boolean, detail = ''): void {
  checks += 1
  const line = `  ${ok ? 'ok  ' : 'FAIL'} ${String(checks).padStart(2, '0')} ${name}`
  process.stdout.write(detail === '' ? `${line}\n` : `${line}  [${detail}]\n`)
  if (!ok) throw new Error(`hubspot selftest failed: ${name} ${detail}`)
}

function eq(name: string, got: JsonValue | undefined, want: JsonValue): void {
  const a = JSON.stringify(got)
  const b = JSON.stringify(want)
  check(name, a === b, a === b ? '' : `got ${a} want ${b}`)
}

// The shared fixture with its first contact, Rosa Valdez, made last: a search
// that answers in the order records were stored would still name her first.
function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'hubspot-selftest-'))
  const seed = JSON.parse(
    readFileSync(join(INTEG, 'fixtures', 'hubspot', 'v1.json'), 'utf8'),
  ) as Seed
  const rosa = seed.records.find((record) => record.id === '101')
  if (rosa !== undefined) rosa.createdAt = '2026-06-10T15:00:00.000Z'
  const at = '2026-06-20T15:00:00.000Z'
  for (const [kind, id, properties] of PROBED)
    seed.records.push({ kind, id, properties, createdAt: at, updatedAt: at })
  mkdirSync(join(root, 'hubspot'))
  writeFileSync(join(root, 'hubspot', 'v1.json'), JSON.stringify(seed))
  return root
}

interface Fake {
  child: ChildProcessByStdio<null, Readable, Readable>
  endpoint: string
}

async function launch(root: string): Promise<Fake> {
  const child = spawn(
    join(INTEG, 'node_modules', '.bin', 'tsx'),
    [join(HERE, 'main.ts'), '--port', '0', '--fixture-root', root],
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

// The IDs a search's text finds, in the order the fake answers them.
async function found(at: string, kind: string, query: string, more: Obj = {}): Promise<string[]> {
  const response = await fetch(`${at}/crm/v3/objects/${kind}/search`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ query, ...more }),
  })
  const body = (await response.json()) as { results?: { id: string }[] }
  if (!response.ok || !Array.isArray(body.results)) {
    const said = `${String(response.status)} ${JSON.stringify(body)}`
    throw new Error(`hubspot selftest failed: searching ${kind} for ${query} answered ${said}`)
  }
  return body.results.map((row) => row.id)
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

const root = fixtureRoot()
const fake = await launch(root)
try {
  await text(fake.endpoint)
  await numbers(fake.endpoint)
  await phones(fake.endpoint)
  await activities(fake.endpoint)
  process.stdout.write(`hubspot selftest: ${String(checks)} checks passed\n`)
} finally {
  fake.child.kill()
  rmSync(root, { recursive: true, force: true })
}
