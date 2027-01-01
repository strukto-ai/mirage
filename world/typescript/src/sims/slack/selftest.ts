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

// What the battery cannot see, because mirage never asks for it: the calls
// slack-mcp-server makes before and around its tools. auth.test is its first
// call and names the URL every later one goes to, client.userBoot must answer
// before it starts, channels_list prints each channel's topic, purpose and
// member count, conversations_replies reads a thread, and slack-go sends every
// argument as a form body.

import { isDeepStrictEqual } from 'node:util'

import { start } from '../../engine/index.ts'
import type { JsonValue } from '../../engine/index.ts'
import { slackSim } from './sim.ts'
import { matchesWords, parseQuery, withinDates } from './query.ts'
import { fixtures } from '../../paths.ts'
import { check, passed } from '../../testkit.ts'

const FIXTURES = fixtures()

type Json = Record<string, JsonValue>

const TENANT = 'selftest-slack'
const UNIT = 'selftest-unit'
const PEOPLE = 'selftest-people'
const CLOCK = 'selftest-clock'
// 2024-02-10T12:00:00Z
const NOON = 1707566400
const THREAD = '1762352718.000015'
const REPLY = '1762352873.000016'

function eq(name: string, got: JsonValue | undefined, want: JsonValue): void {
  const same = isDeepStrictEqual(got, want)
  check(name, same, same ? '' : `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`)
}

function decoded(cursor: JsonValue | undefined): string {
  return Buffer.from(String(cursor), 'base64').toString('utf8')
}

// Two messages and what real Slack's search answered on each: the searches that
// found it, and the ones that did not.
const SEARCHED: [string, string[], string[]][] = [
  [
    "$1,250.00 then $1,475 then $45.00; unit 18C, door #118, beds 7B/9B, ticket MT-2026-1029, ready to e-sign, phones 555-123-4567 and (512) 555-0199, due 6/30/2026 at 10:45, write kaya.lee@acmepm.com or see harborpm.com, file rent_roll, don't wait, Wanda's leasing desk signed two gates and the breezeways, renewal countersigned, running late, quickly paid companies, on-site",
    [
      '$1,250.00',
      '"$1,250.00"',
      '1,250.00',
      '$1,250',
      '"$1,250"',
      '1,250',
      '"1,250"',
      '250',
      '$1,475',
      '"$1,475"',
      '1,475',
      '1475',
      '475',
      '$45.00',
      '"$45.00"',
      '45.00',
      '45',
      '18C',
      'C',
      '#118',
      '"#118"',
      '118',
      '7B',
      '9B',
      '7B/9B',
      'B/9',
      'MT-2026-1029',
      '1029',
      'MT',
      '2026-1029',
      'e-sign',
      '"e-sign"',
      'sign',
      'esign',
      '555-123-4567',
      '5551234567',
      '123-4567',
      '4567',
      '(512) 555-0199',
      '555-0199',
      '6/30/2026',
      '6/30',
      '"6/30"',
      '30',
      '10:45',
      '1045',
      'kaya.lee@acmepm.com',
      'kaya',
      'kaya.lee',
      'acmepm',
      'acmepm.com',
      'harborpm',
      'harborpm.com',
      'rent_roll',
      'rent',
      'roll',
      "don't",
      'dont',
      'Wanda',
      'Wandas',
      'lease',
      'leases',
      'leasing',
      'leased',
      'signs',
      'signing',
      'gate',
      'gated',
      'breezeway',
      'renew',
      'renewals',
      'countersign',
      'run',
      'company',
      'site',
      'onsite',
      'late',
      'lately',
      'desks',
    ],
    [
      '1250.00',
      '1250',
      '8C',
      '"8C"',
      '18',
      '029',
      '5125550199',
      '"leases"',
      'breeze',
      'eezew',
      'quick',
      'pay',
      'pays',
      'compan',
    ],
  ],
  [
    'unit 43B then R12 then 7D, also covid19 and PO-5521 plus WO5377, floor 2nd, 12 x 14 paint',
    [
      '43B',
      'B',
      'R12',
      'R',
      '12',
      '7D',
      'D',
      'covid',
      'PO-5521',
      'PO5521',
      '5521',
      'WO5377',
      'WO',
      '5377',
      'WO-5377',
      'nd',
      'x',
    ],
    ['43', '3B', '43 B', 'C', 'q', '7', '19', '521', '2', '5', '"43"'],
  ],
]

// What live Slack found of a message of its own day, Tuesday 2026-12-22, by the
// date terms of a query, on that day.
const TUESDAY = new Date('2026-12-22T21:48:00Z')
const DATED = {
  found: [
    ...['today', 'Today', 'week', 'month', 'year', 'december', 'Dec', '2026', '2026-12'],
    ...['12/22/2026', '2026/12/22', '12-22-2026', '12/22', '2026/12', 'tuesday', 'tue'],
  ].flatMap((value) => [`on:${value}`, `during:${value}`, `-after:${value}`, `-before:${value}`]),
  after: [
    ...['yesterday', 'november', 'nov', 'january', 'jan', 'jun', 'sept', '2025', '2026-11'],
    ...['2026-12-2', '2026-1-5', '1/5/2026', 'monday', 'mon', 'wed'],
  ],
  before: ['2027', '2027-01'],
  unread: [
    ...['tomorrow', '22/12/2026', '12/2026', 'dec-22', 'december-2026', '12-22', 'tues', 'thurs'],
    ...['zzz', '', '0', '22', '2026-13-40', '2026-02-31', '2026-12-22T10:00', 'tuesday,'],
  ],
  together: [
    'on:yesterday on:today',
    'on:today during:yesterday',
    'AFTER:2025 On:today',
    'after:2025 after:november',
    '-after:2027',
    '-on:zzz',
  ],
  apart: [
    'AFTER:2027',
    'After:2025 ON:yesterday',
    'after:2027 after:2025',
    'after:2025 after:2027',
    'before:2025 before:2027',
    'before:2027 before:2025',
    '-on:today',
    '-during:today',
    '-after:november',
    '-before:2027',
    'after:12/25',
    'on:sep',
  ],
}

// Whether a query's dates find a message of an hour before.
function dated(query: string): boolean {
  return withinDates(TUESDAY.getTime() / 1000 - 3600, parseQuery(query, TUESDAY))
}

// Which of some moments a query's dates find.
function edges(query: string, moments: string[], zone: string | null = null): boolean[] {
  const parsed = parseQuery(query, TUESDAY, zone)
  return moments.map((at) => withinDates(Date.parse(at) / 1000, parsed))
}

async function main(): Promise<void> {
  const { found, after, before, unread, together, apart } = DATED
  eq(
    'a date a message has finds it',
    [...found, ...together].filter((q) => !dated(q)),
    [],
  )
  eq(
    'a date a message has not misses it',
    [...after, ...before]
      .flatMap((value) => [`on:${value}`, `during:${value}`])
      .concat(apart)
      .filter(dated),
    [],
  )
  eq(
    'a message is after a span once it ends, and before one until it begins',
    [
      after.filter((value) => !dated(`after:${value}`) || dated(`before:${value}`)),
      before.filter((value) => !dated(`before:${value}`) || dated(`after:${value}`)),
    ],
    [[], []],
  )
  eq(
    'a date Slack cannot read finds nothing, whichever term it is in',
    unread.flatMap((v) => [`on:${v}`, `during:${v}`, `before:${v}`, `after:${v}`]).filter(dated),
    [],
  )
  eq(
    'a month and a year run from their first second to their last',
    [
      edges('during:june', [
        '2026-05-31T23:59:59Z',
        '2026-06-01',
        '2026-06-30T23:59:59Z',
        '2026-07-01',
      ]),
      edges('during:2025', [
        '2024-12-31T23:59:59Z',
        '2025-01-01',
        '2025-12-31T23:59:59Z',
        '2026-01-01',
      ]),
    ],
    [
      [false, true, true, false],
      [false, true, true, false],
    ],
  )
  const day = ['2026-12-21T23:59:59Z', '2026-12-22', '2026-12-22T23:59:59Z', '2026-12-23']
  eq(
    'a day ends as the next begins',
    ['on:today', 'before:today', 'after:today'].map((query) => edges(query, day)),
    [
      [false, true, true, false],
      [true, false, false, false],
      [false, false, false, true],
    ],
  )
  eq(
    'a weekday still to come this week is the last one there was',
    edges('on:wednesday', ['2026-12-16', '2026-12-17', '2026-12-23']),
    [true, false, false],
  )
  // The first is as live Slack answered on 2026-12-22. On 2026-03-08 the clocks of
  // Los Angeles went forward, so that day had 23 hours.
  const la = 'America/Los_Angeles'
  eq(
    'a day is one of the zone of who searches',
    [
      edges('on:2026-12-21', ['2026-12-21T07:59:59Z', '2026-12-22T00:20:00Z'], la),
      edges('on:2026-12-22', ['2026-12-22T00:20:00Z', '2026-12-23T07:59:59Z'], la),
      edges('on:2026-03-08', ['2026-03-08T08:00:00Z', '2026-03-09T07:00:00Z'], la),
      edges('on:today', ['2026-12-22T18:29:59Z', '2026-12-22T18:30:00Z'], 'Asia/Kolkata'),
    ],
    [
      [false, true],
      [false, true],
      [true, false],
      [false, true],
    ],
  )
  const labelled = performance.now()
  parseQuery(`-from:${'|'.repeat(200_000)}`)
  eq('a label that never closes is read in one pass', performance.now() - labelled < 1000, true)
  for (const [text, found, missed] of SEARCHED) {
    const hits = [...found, ...missed].filter((q) => matchesWords([text], parseQuery(q)))
    eq('a message is found by what finds it on Slack', hits, found)
  }
  const sim = await start(slackSim, { fixtureRoot: FIXTURES })
  const call = async (
    method: string,
    form: Record<string, string> = {},
    at = '',
  ): Promise<Json> => {
    const response = await fetch(`${sim.endpoint}${at}/api/${method}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer xoxb-${TENANT}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(form).toString(),
    })
    return (await response.json()) as Json
  }
  try {
    await fetch(`${sim.endpoint}/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenants: [TENANT], fixture: 'v1' }),
    })

    const auth = await call('auth.test')
    eq('auth.test names the sim as the workspace', auth.url, `${sim.endpoint}/`)
    eq(
      'a token for an unseeded workspace is refused',
      (await call('auth.test', {}, '/_run/r1')).error,
      'invalid_auth',
    )
    await fetch(`${sim.endpoint}/_run/r1/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenants: [TENANT], world: { tables: {} } }),
    })
    eq(
      'auth.test names the token holder and workspace',
      [auth.user_id!, auth.team_id!],
      ['UBOT', TENANT],
    )
    eq(
      'auth.test keeps the run a client comes back to',
      (await call('auth.test', {}, '/_run/r1')).url,
      `${sim.endpoint}/_run/r1/`,
    )
    const boot = await call('client.userBoot')
    eq('client.userBoot answers', boot.ok, true)
    eq('client.userBoot lists DMs, none shared', (boot.ims as Json[]).length, 10)

    const types = 'public_channel,private_channel'
    const listed = async (selected: string): Promise<string[]> =>
      ((await call('conversations.list', { types: selected })).channels as Json[]).map((c) =>
        String(c.id),
      )
    eq('public-only conversation list excludes private channels', await listed('public_channel'), [
      'C1',
      'C10',
      'C2',
      'C3',
      'C4',
      'C6',
      'C7',
      'C8',
      'C9',
    ])
    eq('private-only conversation list excludes public channels', await listed('private_channel'), [
      'C5',
    ])
    const first = await call('conversations.list', { types, limit: '1' })
    const channels = first.channels as Json[]
    eq('conversations.list honours limit', channels.length, 1)
    eq(
      'a channel carries topic, purpose and its member count',
      [
        channels[0]!.name_normalized!,
        (channels[0]!.topic as Json).value!,
        String((channels[0]!.purpose as Json).value).slice(0, 19),
        channels[0]!.num_members!,
      ],
      ['general', '', 'Share announcements', 16],
    )
    const cursor = (first.response_metadata as Json).next_cursor
    eq('the cursor names the next conversation', decoded(cursor), 'team:C10')
    const seen: string[] = [String(channels[0]!.id)]
    let next = String(cursor)
    while (next !== '') {
      const page = await call('conversations.list', { types, limit: '3', cursor: next })
      for (const one of page.channels as Json[]) seen.push(String(one.id))
      next = String((page.response_metadata as Json).next_cursor)
    }
    eq('following the cursor lists every channel once', seen, [
      'C1',
      'C10',
      'C2',
      'C3',
      'C4',
      'C5',
      'C6',
      'C7',
      'C8',
      'C9',
    ])
    eq(
      'an unknown cursor is refused',
      (await call('conversations.list', { cursor: 'bm9wZQ==' })).error,
      'invalid_cursor',
    )

    const historyPage = await call('conversations.history', { channel: 'C4', limit: '1' })
    const nextHistory = await call('conversations.history', {
      channel: 'C4',
      limit: '1',
      cursor: String((historyPage.response_metadata as Json).next_cursor),
    })
    check(
      'history follows its cursor',
      historyPage.has_more === true &&
        (historyPage.messages as Json[])[0]!.ts !== (nextHistory.messages as Json[])[0]!.ts,
    )
    const wholeHistory = (await call('conversations.history', { channel: 'C4' })).messages as Json[]
    const pagedHistory: JsonValue[] = []
    let historyCursor = ''
    do {
      const page = await call('conversations.history', {
        channel: 'C4',
        limit: '2',
        ...(historyCursor === '' ? {} : { cursor: historyCursor }),
      })
      for (const one of page.messages as Json[]) pagedHistory.push(one.ts!)
      historyCursor = String((page.response_metadata as Json).next_cursor)
    } while (historyCursor !== '')
    eq(
      'following the history cursor lists every message once',
      pagedHistory,
      wholeHistory.map((m) => m.ts!),
    )
    eq(
      'an unknown history cursor is refused',
      (
        await call('conversations.history', {
          channel: 'C4',
          cursor: Buffer.from('next_ts:1000000000000001', 'utf8').toString('base64'),
        })
      ).error,
      'invalid_cursor',
    )
    const microseconds = await call('conversations.history', {
      channel: 'C4',
      oldest: THREAD.replace('.000015', '.15'),
      latest: THREAD,
      inclusive: 'true',
    })
    eq(
      'history timestamps use a microsecond suffix',
      (microseconds.messages as Json[]).map((m) => m.ts!),
      [THREAD],
    )

    const thread = await call('conversations.replies', { channel: 'C4', ts: THREAD })
    const messages = thread.messages as Json[]
    eq(
      'a thread is its parent then its replies',
      messages.map((m) => m.ts!),
      [THREAD, REPLY],
    )
    eq(
      'the parent counts its replies',
      [messages[0]!.thread_ts!, messages[0]!.reply_count!, messages[0]!.reply_users!],
      [THREAD, 1, ['U17']],
    )
    eq(
      'a reply names its thread and its parent author',
      [messages[1]!.thread_ts!, messages[1]!.parent_user_id!],
      [THREAD, 'U3'],
    )
    eq(
      'a reply ts answers that reply alone',
      ((await call('conversations.replies', { channel: 'C4', ts: REPLY })).messages as Json[]).map(
        (m) => m.ts!,
      ),
      [REPLY],
    )
    const after = (
      await call('conversations.replies', { channel: 'C4', ts: THREAD, oldest: THREAD })
    ).messages as Json[]
    eq(
      'oldest bounds the replies and never the parent',
      after.map((m) => m.ts!),
      [THREAD, REPLY],
    )
    eq('a bounded reply still names its parent author', after[1]!.parent_user_id!, 'U3')
    const before = (
      await call('conversations.replies', { channel: 'C4', ts: THREAD, latest: REPLY })
    ).messages as Json[]
    eq(
      'a parent bounded away from its replies still counts them',
      [before.length, before[0]!.reply_count!, before[0]!.latest_reply!],
      [1, 1, REPLY],
    )
    eq(
      'an unknown thread is refused',
      (await call('conversations.replies', { channel: 'C4', ts: '1.000000' })).error,
      'thread_not_found',
    )
    eq(
      'an unknown channel is refused',
      (await call('conversations.replies', { channel: 'C99', ts: THREAD })).error,
      'channel_not_found',
    )
    eq(
      'history reads its arguments from a form body',
      ((await call('conversations.history', { channel: 'C4', limit: '1' })).messages as Json[])
        .length,
      1,
    )

    for (const [query, total] of [
      ['"deploying" from:@marcus', 2],
      ['"deploying" from:<@U8>', 2],
      ['"deploying" in:#engineering', 4],
      ['"deploying" in:engineering', 4],
      ['"deploying" in:engineering from:<@U8>', 2],
      ['"deploying" in:absent', 0],
      ['"in:engineering"', 0],
      ['"deploying" in:##engineering', 4],
      ['"deploying" in:##engineering from:<@U8>', 2],
      ['has::rocket:', 13],
      ['in:#engineering has::rocket:', 2],
      ['"deploying" in:#engineering has::rocket:', 0],
      ['"has::rocket:"', 0],
    ] as const) {
      const response = await fetch(`${sim.endpoint}/api/search.messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer xoxp-${TENANT}` },
        body: new URLSearchParams({ query }),
      })
      const reply = (await response.json()) as Json
      eq(query, (reply.messages as Json).total, total)
    }

    await fetch(`${sim.endpoint}/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenants: [TENANT], fixture: 'search' }),
    })
    const search = async (
      method: string,
      token: string,
      transport: string,
      params: Record<string, string> = {},
    ): Promise<Json> => {
      const form = new URLSearchParams({ query: 'searchable during:2025-11-03', ...params })
      const headers: Record<string, string> = {
        'Content-Type': 'application/x-www-form-urlencoded',
      }
      if (transport === 'header') headers.Authorization = `Bearer ${token}-${TENANT}`
      else form.set('token', `${token}-${TENANT}`)
      const response = await fetch(
        `${sim.endpoint}/api/${method}${transport === 'query' ? '?' + form.toString() : ''}`,
        {
          method: transport === 'query' ? 'GET' : 'POST',
          headers,
          ...(transport === 'query' ? {} : { body: form.toString() }),
        },
      )
      eq('search uses the Slack HTTP success envelope', response.status, 200)
      return (await response.json()) as Json
    }
    for (const token of ['xoxp', 'xoxc']) {
      for (const transport of ['header', 'form', 'query']) {
        const all = await search('search.all', token, transport)
        const messages = (await search('search.messages', token, transport)).messages as Json
        const files = (await search('search.files', token, transport)).files as Json
        eq('search.all shares message format with search.messages', all.messages ?? null, messages)
        eq('search.all shares file format with search.files', all.files, files)
        eq('search omits joins/leaves and keeps conversation activity', messages.total, 3)
        eq(
          'search preserves subtype',
          (messages.matches as Json[]).at(-1)!.subtype,
          'channel_convert_to_private',
        )
        eq('search.files has its own total', files.total, 1)
      }
    }
    const dayAfter = { query: 'searchable during:2025-11-04' }
    eq(
      'a file is found by its day too',
      ((await search('search.files', 'xoxp', 'form', dayAfter)).files as Json).total,
      0,
    )
    eq(
      'bot search remains refused',
      (await search('search.all', 'xoxb', 'form')).error,
      'not_allowed_token_type',
    )
    eq(
      'during and on match the same day',
      (await search('search.messages', 'xoxc', 'form')).messages ?? null,
      (await search('search.messages', 'xoxc', 'form', { query: 'searchable on:2025-11-03' }))
        .messages ?? null,
    )
    const second = (await search('search.messages', 'xoxc', 'form', { count: '1', page: '2' }))
      .messages as Json
    eq('pagination totals are not truncated to count', second.total, 3)
    eq(
      'pagination selects a distinct second result',
      (second.matches as Json[]).map((m) => m.ts!),
      ['1762186003.000001'],
    )
    eq('paging matches the Slack wire format', second.paging, {
      count: 1,
      total: 3,
      page: 2,
      pages: 3,
    })
    eq(
      'unknown channels do not broaden search',
      ((await search('search.messages', 'xoxc', 'form', { query: 'in:#absent' })).messages as Json)
        .total,
      0,
    )
    const absent = (await search('search.messages', 'xoxc', 'form', { query: 'nowhere at all' }))
      .messages as Json
    eq('an empty search starts at 1 and ends at 0', absent.pagination ?? null, {
      total_count: 0,
      page: 1,
      page_count: 0,
      per_page: 20,
      first: 1,
      last: 0,
    })
    // [page, per_page, page_count, first, last, warnings], as live Slack numbered
    // each on 2026-12-22.
    const paged = async (params: Record<string, string>): Promise<JsonValue> => {
      const reply = await search('search.messages', 'xoxc', 'form', params)
      if (reply.error !== undefined) return reply.error
      const { matches, pagination, paging } = reply.messages as Record<string, Json>
      const p = pagination!
      eq('both page blocks agree', paging!, {
        count: p.per_page!,
        total: p.total_count!,
        page: p.page!,
        pages: p.page_count!,
        ...(p.warnings === undefined ? {} : { warnings: p.warnings }),
      })
      const counted = (matches as JsonValue as JsonValue[]).length
      eq('a page holds what it numbers', Number(p.last) - Number(p.first) + 1, counted)
      return [p.page!, p.per_page!, p.page_count!, p.first!, p.last!, p.warnings ?? null]
    }
    const none = { query: 'nowhere at all' }
    const cases: [Record<string, string>, JsonValue][] = [
      [{ page: '3' }, [3, 20, 1, 41, 40, ['max_total_pages']]],
      [{ page: '100' }, [100, 20, 1, 1981, 1980, ['max_total_pages']]],
      [{ page: '101' }, [1, 20, 1, 1, 3, ['max_page_limit']]],
      [{ page: '-1' }, [1, 20, 1, 1, 3, null]],
      [{ page: '0' }, [1, 20, 1, 1, 3, null]],
      [{ count: '2', page: '2' }, [2, 2, 2, 3, 3, null]],
      [{ count: '100' }, [1, 100, 1, 1, 3, null]],
      [{ count: '101' }, [1, 20, 1, 1, 3, ['max_count_limit']]],
      [{ count: '-1' }, [1, 1, 3, 1, 1, null]],
      [{ count: '0' }, [1, 0, 0, 1, 0, null]],
      [{ count: '0', page: '2' }, [2, 0, 0, 1, 0, null]],
      [{ count: '200', page: '101' }, [1, 20, 1, 1, 3, ['max_count_limit', 'max_page_limit']]],
      [{ count: '200', page: '5' }, [5, 20, 1, 81, 80, ['max_count_limit', 'max_total_pages']]],
      [{ ...none, page: '3' }, [3, 20, 0, 41, 40, null]],
      [{ ...none, page: '101' }, [1, 20, 0, 1, 0, ['max_page_limit']]],
      [{ ...none, sort_dir: '' }, [1, 20, 0, 1, 0, null]],
      ...['abc', '', '1.5'].flatMap((bad): [Record<string, string>, JsonValue][] => [
        [{ count: bad }, 'invalid_arguments'],
        [{ page: bad }, 'invalid_arguments'],
      ]),
      [{ query: '', count: 'abc' }, 'invalid_arguments'],
      [{ query: '', sort_dir: 'up' }, 'invalid_arguments'],
    ]
    const numbered: JsonValue[] = []
    for (const [params] of cases) numbered.push(await paged(params))
    eq(
      'a page is numbered, limited and refused as Slack does',
      numbered,
      cases.map(([, want]) => want),
    )
    const queryless: JsonValue[] = []
    for (const method of ['search.messages', 'search.files', 'search.all']) {
      for (const query of ['', '?query=', '?query=%20']) {
        const headers = { Authorization: `Bearer xoxp-${TENANT}` }
        const response = await fetch(`${sim.endpoint}/api/${method}${query}`, { headers })
        queryless.push(((await response.json()) as Json).error ?? null)
      }
    }
    eq(
      'a search needs a query, and one with a word in it',
      queryless,
      [1, 2, 3].flatMap(() => ['invalid_arguments', 'no_query', 'no_query']),
    )
    for (const method of ['search.messages', 'search.all']) {
      for (const query of [
        'FROM:@ana',
        'IN:#general',
        '-IN:#quiet FROM:<@U1>',
        'from:@ana',
        'from:ana',
        'from:<@U1>',
        'in:#general',
        'in:##general',
        'in:##general from:<@U1>',
      ]) {
        const result = await search(method, 'xoxp', 'form', { query })
        eq(`${method} scopes ${query}`, (result.messages as Json).total, 3)
      }
      for (const query of [
        'from:<@U404>',
        '-FROM:@ana',
        'in:##absent',
        '"from:<@U1>"',
        '"in:##general"',
      ]) {
        const result = await search(method, 'xoxp', 'form', { query })
        eq(`${method} does not broaden ${query}`, (result.messages as Json).total, 0)
      }
    }
    eq(
      'file search cannot ignore an ID author filter',
      ((await search('search.files', 'xoxp', 'form', { query: 'from:<@U1>' })).files as Json).total,
      0,
    )
    eq(
      'file search accepts doubled channel markers',
      (
        (await search('search.files', 'xoxp', 'form', { query: 'in:##general searchable' }))
          .files as Json
      ).total,
      1,
    )
    const rendered = (await search('search.messages', 'xoxp', 'form')).messages as Json
    eq(
      'search renders emphasis and named mentions while preserving underscores in words',
      (rendered.matches as Json[])[0]!.text,
      'searchable message from <@U1|Ana>; snake_case and _unclosed',
    )
    const linked = (rendered.matches as Json[])[0]!
    eq(
      "a search's permalink is on the workspace's Slack address",
      linked.permalink,
      `https://${TENANT}.slack.com/archives/C1/p${String(linked.ts).replace('.', '')}`,
    )
    const ACME = 'Acme_Corp_'
    await fetch(`${sim.endpoint}/_run/acme/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenants: [ACME], fixture: 'search' }),
    })
    const acme = (await (
      await fetch(`${sim.endpoint}/_run/acme/api/search.messages?query=searchable`, {
        headers: { Authorization: `Bearer xoxp-${ACME}` },
      })
    ).json()) as Json
    eq(
      "the address is the workspace's name as a host can spell it",
      new URL(String(((acme.messages as Json).matches as Json[])[0]!.permalink)).host,
      'acme-corp.slack.com',
    )
    const history = (await call('conversations.history', { channel: 'C1' })).messages as Json[]
    eq(
      'history keeps stored emphasis and bare mentions',
      history[1]!.text,
      'searchable _message_ from <@U1>; snake_case and _unclosed',
    )
    eq(
      'history preserves joins and leaves as activity',
      history.filter((m) => m.subtype).map((m) => m.subtype!),
      ['channel_convert_to_private', 'channel_leave', 'channel_join'],
    )
    const replies = (
      await call('conversations.replies', { channel: 'C1', ts: '1762186002.000001' })
    ).messages as Json[]
    eq('replies preserve the parent subtype', replies[0]!.subtype, 'channel_convert_to_private')

    // The unit world: random (C2) is private to ana (U1), D1 is ana's DM, and
    // plan.txt is uploaded in general and shared again in random two days on.
    await fetch(`${sim.endpoint}/_run/${UNIT}/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenants: [UNIT], fixture: 'unit' }),
    })
    const unit = async (
      token: string,
      method: string,
      form: Record<string, string>,
    ): Promise<Json> => {
      const response = await fetch(`${sim.endpoint}/_run/${UNIT}/api/${method}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams(form).toString(),
      })
      return (await response.json()) as Json
    }
    const unitListing = async (token: string): Promise<JsonValue> =>
      (
        (await unit(token, 'conversations.list', { types: 'public_channel,private_channel,im' }))
          .channels as Json[]
      ).map((c) => c.id!)
    eq('a token naming no one lists every conversation', await unitListing(`xoxp-${UNIT}`), [
      'C1',
      'C2',
      'D1',
    ])
    eq('a holder lists only what they are in', await unitListing(`xoxp-${UNIT}.U2`), ['C1'])
    const unitFound = async (token: string): Promise<JsonValue> =>
      (
        ((await unit(token, 'search.messages', { query: 'deploy' })).messages as Json)
          .matches as Json[]
      )
        .map((m) => String((m.channel as Json).id))
        .sort()
    eq('a holder searches only what they are in', await unitFound(`xoxp-${UNIT}.U2`), ['C1', 'C1'])
    eq('a token naming no one searches everything', await unitFound(`xoxp-${UNIT}`), [
      'C1',
      'C1',
      'C2',
      'D1',
    ])
    eq(
      'a holder outside a private channel does not find it',
      (await unit(`xoxp-${UNIT}.U2`, 'conversations.history', { channel: 'C2' })).error,
      'channel_not_found',
    )
    eq(
      'conversations.info renders one conversation as the listing does',
      ((await unit(`xoxb-${UNIT}`, 'conversations.info', { channel: 'D1' })).channel as Json).user,
      'U1',
    )
    eq(
      'conversations.info does not find a private channel for one outside it',
      (await unit(`xoxp-${UNIT}.U2`, 'conversations.info', { channel: 'C2' })).error,
      'channel_not_found',
    )
    const plan = (
      ((await unit(`xoxp-${UNIT}`, 'search.files', { query: 'Launch' })).files as Json)
        .matches as Json[]
    )[0]!
    eq('a shared file names every message that shares it', plan.shares, {
      public: { C1: [{ ts: '1762300860.000001', channel_name: 'general' }] },
      private: { C2: [{ ts: '1762473660.000001', channel_name: 'random' }] },
    })
    eq('a shared file keeps its upload time', plan.timestamp, 1762300860)
    const shared = (await unit(`xoxb-${UNIT}`, 'conversations.history', { channel: 'C2' }))
      .messages as Json[]
    eq(
      'a share shows the file on its message, downloaded under the run',
      ((shared[0]!.files as Json[])[0] as Json).url_private_download,
      `${sim.endpoint}/_run/${UNIT}/files/download/F1`,
    )
    eq(
      'a holder sees a shared file only where they see a share',
      (
        ((await unit(`xoxp-${UNIT}.U2`, 'search.files', { query: 'Launch' })).files as Json)
          .matches as Json[]
      ).map((f) => f.shares!),
      [{ public: { C1: [{ ts: '1762300860.000001', channel_name: 'general' }] } }],
    )
    const scoped = async (query: string): Promise<JsonValue> =>
      ((await unit(`xoxp-${UNIT}.U2`, 'search.files', { query })).files as Json).total!
    eq('a holder finds no file in a channel they do not see', await scoped('Launch in:#random'), 0)
    eq('a holder finds a file in a channel they see', await scoped('Launch in:#general'), 1)
    eq('a file search leaves out a channel', await scoped('Launch -in:#general'), 0)
    eq(
      'a file search takes a channel mention',
      [await scoped('Launch in:<#C1|x>'), await scoped('Launch -in:<#C1>')],
      [1, 0],
    )
    eq(
      'search.all fails as its message search does',
      (await unit(`xoxp-${UNIT}`, 'search.all', { query: 'deploy', sort_dir: 'sideways' })).error,
      'invalid_arguments',
    )
    eq(
      'files.list takes the bot as the user',
      (await unit(`xoxp-${UNIT}`, 'files.list', { user: 'UBOT' })).ok,
      true,
    )
    const planIn = async (token: string, form: Record<string, string>): Promise<JsonValue> =>
      (((await unit(token, 'files.list', form)).files ?? []) as Json[])
        .filter((f) => f.id === 'F1')
        .map((f) => f.channels!)
    eq('a file list names every channel that shares a file', await planIn(`xoxp-${UNIT}`, {}), [
      ['C1', 'C2'],
    ])
    eq('a holder lists a file only where they see a share', await planIn(`xoxp-${UNIT}.U2`, {}), [
      ['C1'],
    ])
    eq(
      'a holder lists no file of a channel they do not see',
      (await unit(`xoxp-${UNIT}.U2`, 'files.list', { channel: 'C2' })).error,
      'channel_not_found',
    )
    eq(
      'a member lists the files shared in a private channel',
      await planIn(`xoxp-${UNIT}.U1`, { channel: 'C2' }),
      [['C1', 'C2']],
    )
    const db = sim.runtime.pool.sql(UNIT)
    const home = db.prepare('UPDATE SlackFile SET channelId = ? WHERE tenant = ? AND id = ?')
    const fileCount = async (token: string): Promise<JsonValue> =>
      ((await unit(token, 'files.list', {})).paging as Json).total!
    home.run('C2', UNIT, 'F4')
    eq(
      'a holder lists no file shared only where they are not',
      [await fileCount(`xoxp-${UNIT}.U2`), await fileCount(`xoxp-${UNIT}.U1`)],
      [3, 4],
    )
    home.run('C1', UNIT, 'F4')
    const people = async (form: Record<string, string>): Promise<Json> =>
      await unit(`xoxb-${UNIT}`, 'users.list', form)
    const seeded = ((await people({})).members as Json[]).length
    const add = db.prepare(
      'INSERT INTO User (tenant, id, name, realName, email, seq) VALUES (?, ?, ?, ?, ?, ?)',
    )
    for (let n = 0; n < 1000; n++)
      add.run(UNIT, `UMANY${String(n)}`, `many${String(n)}`, '', '', 100 + n)
    const everyone = await people({})
    eq(
      'users.list with no limit answers everyone, past a page',
      [(everyone.members as Json[]).length, (everyone.response_metadata as Json).next_cursor!],
      [seeded + 1000, ''],
    )
    eq(
      'users.list caps an asked limit at 1000',
      ((await people({ limit: '5000' })).members as Json[]).length,
      1000,
    )
    const shareTs = '1762473660.000001'
    db.prepare("UPDATE Message SET userId = 'UBOT' WHERE tenant = ? AND ts = ?").run(UNIT, shareTs)
    const deleted = await fetch(`${sim.endpoint}/_run/${UNIT}/api/chat.delete`, {
      method: 'POST',
      headers: { Authorization: `Bearer xoxb-${UNIT}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'C2', ts: shareTs }),
    })
    eq('a bot deletes a sharing message it posted', ((await deleted.json()) as Json).ok, true)
    eq(
      'a deleted message no longer shares its file',
      (
        ((await unit(`xoxp-${UNIT}`, 'search.files', { query: 'Launch' })).files as Json)
          .matches as Json[]
      ).map((f) => f.shares!),
      [{ public: { C1: [{ ts: '1762300860.000001', channel_name: 'general' }] } }],
    )
    const posted = async (method: string, body: Json): Promise<Json> => {
      const response = await fetch(`${sim.endpoint}/_run/${UNIT}/api/${method}`, {
        method: 'POST',
        headers: { Authorization: `Bearer xoxb-${UNIT}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      return (await response.json()) as Json
    }
    const refused = async (method: string, body: Json): Promise<JsonValue> =>
      (await posted(method, body)).error!
    const now = Math.floor(Date.now() / 1000)
    const later = { channel: 'C1', text: 'later' }
    const schedule = async (after: number): Promise<JsonValue> =>
      (await posted('chat.scheduleMessage', { ...later, post_at: now + after }))
        .scheduled_message_id!
    eq(
      'a message is scheduled at most 120 days ahead, and never in the past',
      [
        await refused('chat.scheduleMessage', { ...later, post_at: now - 1 }),
        await refused('chat.scheduleMessage', { ...later, post_at: now + 121 * 86_400 }),
        await refused('chat.scheduleMessage', { ...later, text: '', post_at: now + 600 }),
      ],
      ['time_in_past', 'time_too_far', 'no_text'],
    )
    const soon = await schedule(30)
    const tenth = await schedule(600)
    const eleventh = await schedule(700)
    const waiting = await posted('chat.scheduledMessages.list', { channel: 'C1', limit: 2 })
    const rest = await posted('chat.scheduledMessages.list', {
      channel: 'C1',
      limit: 2,
      cursor: (waiting.response_metadata as Json).next_cursor!,
    })
    eq(
      'scheduled messages page',
      [waiting, rest].map((page) => (page.scheduled_messages as Json[]).map((m) => m.id!)),
      [[soon, tenth], [eleventh]],
    )
    eq(
      'a scheduled message is cancelled by its channel, until a minute before it posts',
      [
        await refused('chat.deleteScheduledMessage', {
          channel: 'C404',
          scheduled_message_id: tenth,
        }),
        await refused('chat.deleteScheduledMessage', {
          channel: 'C2',
          scheduled_message_id: tenth,
        }),
        await refused('chat.deleteScheduledMessage', { channel: 'C1', scheduled_message_id: soon }),
        (
          await posted('chat.deleteScheduledMessage', {
            channel: 'C1',
            scheduled_message_id: tenth,
          })
        ).ok!,
        await refused('chat.scheduledMessages.list', { channel: 'C404' }),
      ],
      [
        'channel_not_found',
        'invalid_scheduled_message_id',
        'invalid_scheduled_message_id',
        true,
        'invalid_channel',
      ],
    )
    eq(
      'a conversation opens with one to eight people of the workspace',
      [
        await refused('conversations.open', {}),
        await refused('conversations.open', { users: 'U404' }),
        await refused('conversations.open', { users: 'U1,U2,U3,U4,U5,U6,U7,U8,U9' }),
      ],
      ['channel_not_found', 'user_not_found', 'too_many_users'],
    )
    // Each page as real Slack answered it on 2026-12-03, `+` where more follow.
    const say = async (text: string, thread?: JsonValue): Promise<string> =>
      String(
        (
          await posted('chat.postMessage', {
            channel: 'C1',
            text,
            ...(thread === undefined ? {} : { thread_ts: thread }),
          })
        ).ts,
      )
    const walk = async (method: string, form: Record<string, string>): Promise<string[]> => {
      const pages: string[] = []
      let cursor = ''
      do {
        const page = await unit(`xoxb-${UNIT}`, method, {
          channel: 'C1',
          limit: '3',
          ...form,
          ...(cursor === '' ? {} : { cursor }),
        })
        const texts = (page.messages as Json[]).map((m) => String(m.text)).join('')
        pages.push(texts + (page.has_more === true ? '+' : ''))
        cursor = String((page.response_metadata as Json).next_cursor ?? '')
      } while (cursor !== '')
      return pages
    }
    const parent = await say('P')
    const at: string[] = [parent]
    for (const n of '1234567') at.push(await say(n, parent))
    const threads: [Record<string, string>, string[]][] = [
      [{}, ['P567+', 'P234+', 'P1']],
      [{ latest: at[6]! }, ['P345+', 'P12']],
      [{ oldest: parent }, ['P123+', 'P567']],
      [{ oldest: at[2]! }, ['P345+', 'P7']],
      [{ oldest: at[1]!, latest: at[7]! }, ['P456+', 'P23']],
      [{ oldest: '0' }, ['P567+', 'P234+', 'P1']],
    ]
    for (const [form, pages] of threads) {
      const name = `a thread pages with ${Object.keys(form).join(' and ') || 'no bounds'}`
      eq(name, await walk('conversations.replies', { ts: parent, ...form }), pages)
    }
    const top: string[] = []
    for (const letter of 'ABCDEFGHIJ') top.push(await say(letter))
    const histories: [Record<string, string>, string[]][] = [
      [{ oldest: top[0]! }, ['DCB+', 'GFE+', 'JIH']],
      [{ oldest: top[0]!, inclusive: 'true' }, ['CBA+', 'FED+', 'IHG+', 'J']],
      [{ oldest: top[0]!, latest: top[7]! }, ['GFE+', 'DCB']],
      [{ oldest: top[0]!, latest: top[7]!, inclusive: 'true' }, ['HGF+', 'EDC+', 'BA']],
    ]
    for (const [form, pages] of histories) {
      const name = `a channel pages with ${Object.keys(form).join(' and ')}`
      eq(name, await walk('conversations.history', form), pages)
    }
    eq('a message needs text', await refused('chat.postMessage', { channel: 'C1' }), 'no_text')

    // Writes as a person: ana, ben and cam share general, room is private to
    // ana and ben, quiet is public and holds cam alone, without the bot, and D1
    // is the bot's DM with ana.
    await fetch(`${sim.endpoint}/_run/${PEOPLE}/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tenants: [PEOPLE],
        world: {
          tables: {
            users: ['ana', 'ben', 'cam', 'dan'].map((name, n) => ({
              id: `U${String(n + 1)}`,
              name,
              realName: name,
              email: '',
              deleted: name === 'dan',
            })),
            channels: [
              { id: 'C1', name: 'general', membersJson: ['U1', 'U2', 'U3'] },
              { id: 'C2', name: 'room', isPrivate: true, membersJson: ['U1', 'U2'] },
              { id: 'C3', name: 'quiet', isMember: false, membersJson: ['U3'] },
              { id: 'C4', name: 'closed', isPrivate: true, isMember: false, membersJson: ['U3'] },
            ].map((row) => ({ ...row, kind: 'channel', created: 1 })),
            dms: [{ id: 'D1', name: '', kind: 'im', dmUserId: 'U1', created: 1 }],
            files: [
              { id: 'F1', channelId: 'C2' },
              { id: 'F2', channelId: 'C1' },
              { id: 'F3', channelId: 'C2' },
              { id: 'F4', channelId: 'C404' },
            ].map((row) => ({
              ...row,
              messageTs: '1.000001',
              name: 'a',
              title: 'a',
              mimetype: 'text/plain',
              filetype: 'text',
            })),
            shares: [
              { fileId: 'F1', channelId: 'C1', messageTs: '2.000001' },
              { fileId: 'F2', channelId: 'C2', messageTs: '2.000001' },
              { fileId: 'F3', channelId: 'C404', messageTs: '2.000001' },
            ],
          },
        },
      }),
    })
    const ana = `xoxp-${PEOPLE}.U1`
    const ben = `xoxp-${PEOPLE}.U2`
    const cam = `xoxp-${PEOPLE}.U3`
    const unnamed = `xoxp-${PEOPLE}`
    const bot = `xoxb-${PEOPLE}`
    const send = async (token: string, method: string, body: Json): Promise<Json> => {
      const response = await fetch(`${sim.endpoint}/_run/${PEOPLE}/api/${method}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      return (await response.json()) as Json
    }
    const ask = async (
      token: string,
      method: string,
      form: Record<string, string> = {},
    ): Promise<Json> => await send(token, `${method}?${new URLSearchParams(form).toString()}`, {})
    // Who wrote each message of a conversation and what it says, newest first.
    const read = async (token: string, channel: JsonValue): Promise<JsonValue> => {
      const page = await ask(token, 'conversations.history', { channel: String(channel) })
      return page.ok === true
        ? (page.messages as Json[]).map((m) => `${String(m.user)}: ${String(m.text)}`)
        : page.error!
    }
    const speak = async (token: string, channel: JsonValue, text: string): Promise<Json> =>
      await send(token, 'chat.postMessage', { channel, text })
    const results = async (calls: Promise<Json>[]): Promise<JsonValue> =>
      (await Promise.all(calls)).map((reply) => reply.error ?? reply.ok!)

    const hello = await speak(ana, 'C1', 'hello')
    const beep = await speak(bot, 'C1', 'beep')
    const web = await speak(`xoxc-${PEOPLE}.U2`, 'C1', 'web')
    const stray = await speak(unnamed, 'C1', 'stray')
    eq(
      'a post is by the person its token names, and by the bot when it names no one',
      [hello, beep, web, stray].map((reply) => (reply.message as Json).user!),
      ['U1', 'UBOT', 'U2', 'UBOT'],
    )
    eq('a post is stored under its author', await read(ben, 'C1'), [
      'UBOT: stray',
      'U2: web',
      'UBOT: beep',
      'U1: hello',
    ])
    eq(
      'a person posts only where they are, whether or not the bot is there',
      await results([
        speak(cam, 'C2', 'x'),
        speak(cam, 'D1', 'x'),
        speak(ana, 'C3', 'x'),
        speak(cam, 'C3', 'just me'),
        speak(bot, 'C3', 'x'),
      ]),
      ['channel_not_found', 'channel_not_found', 'not_in_channel', true, 'not_in_channel'],
    )
    eq(
      'a person reads any public channel, and the bot only its own',
      [await read(cam, 'C3'), await read(ana, 'C3'), await read(bot, 'C3')],
      [['U3: just me'], ['U3: just me'], 'not_in_channel'],
    )
    eq(
      'a private channel is found by its people alone, not by a bot outside it',
      [await read(cam, 'C4'), await read(ana, 'C4'), await read(bot, 'C4')],
      [[], 'channel_not_found', 'channel_not_found'],
    )
    const channelsOf = async (token: string): Promise<JsonValue> =>
      ((await ask(token, 'conversations.list')).channels as Json[]).map((c) => c.id!)
    eq(
      'a listing holds every public channel and the private ones its holder is in',
      [
        await channelsOf(cam),
        await channelsOf(ana),
        await channelsOf(bot),
        await channelsOf(unnamed),
      ],
      [
        ['C1', 'C3', 'C4'],
        ['C1', 'C2', 'C3'],
        ['C1', 'C2', 'C3'],
        ['C1', 'C2', 'C3'],
      ],
    )
    const lost = await speak(unnamed, 'C2', 'lost')
    const lostAt = { channel: 'C2', ts: String(lost.ts), timestamp: String(lost.ts) }
    eq(
      'a token naming no one reads as the bot what it wrote as the bot',
      await results(
        [unnamed, bot].flatMap((token) => [
          ask(token, 'conversations.replies', lostAt),
          ask(token, 'reactions.get', lostAt),
          ask(token, 'pins.list', lostAt),
          ask(token, 'conversations.info', lostAt),
          ask(token, 'conversations.members', lostAt),
          ask(token, 'conversations.history', { channel: 'C2' }),
          ask(token, 'files.list', { channel: 'C2' }),
          ask(token, 'conversations.history', { channel: 'C3' }),
          ask(token, 'conversations.replies', { channel: 'C3', ts: '1.000000' }),
        ]),
      ),
      [unnamed, bot].flatMap(() => [
        ...Array<boolean>(7).fill(true),
        'not_in_channel',
        'not_in_channel',
      ]),
    )
    const turnedAway = async (user: string): Promise<JsonValue> => {
      const token = `xoxp-${PEOPLE}.${user}`
      const file = await fetch(`${sim.endpoint}/_run/${PEOPLE}/files/download/F2`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      const answers = await results([
        ask(token, 'auth.test'),
        ask(token, 'conversations.list'),
        ask(token, 'conversations.history', { channel: 'C1' }),
        ask(token, 'search.messages', { query: 'hello' }),
        ask(token, 'files.getUploadURLExternal', { filename: 'a.txt', length: '2' }),
        speak(token, 'C1', 'x'),
        send(token, 'conversations.join', { channel: 'C1' }),
      ])
      return [...new Set(answers as string[]), file.status]
    }
    eq(
      'a token of someone not in the workspace, or deactivated, is refused by every method',
      [await turnedAway('U404'), await turnedAway('U4')],
      [
        ['invalid_auth', 404],
        ['token_revoked', 404],
      ],
    )
    const nowhere = { channel: 'C404', ts: '1.000000', timestamp: '1.000000', name: 'eyes' }
    eq(
      'a conversation there is none of is not found, as a hidden one is not',
      await results(
        [ana, bot].flatMap((token) => [
          ask(token, 'reactions.get', nowhere),
          ask(token, 'pins.list', nowhere),
          send(token, 'chat.update', { ...nowhere, text: 'x' }),
          send(token, 'chat.delete', nowhere),
          send(token, 'reactions.add', nowhere),
          send(token, 'pins.add', nowhere),
          send(token, 'pins.remove', nowhere),
        ]),
      ),
      Array<string>(14).fill('channel_not_found'),
    )

    const toBen = await speak(ana, 'U2', 'hi ben')
    const dm = toBen.channel!
    const opened = async (token: string, users: string): Promise<JsonValue> =>
      ((await send(token, 'conversations.open', { users })).channel as Json).id!
    eq(
      'two people have one DM, whoever opens it',
      [
        await opened(ben, 'U1'),
        await opened(ana, 'U1,U2'),
        await opened(ana, 'U2,U2'),
        (await speak(ben, 'U1', 'hi ana')).channel!,
      ],
      [dm, dm, dm, dm],
    )
    eq(
      'a DM reads the same from both sides and is not found by anyone else',
      [await read(ana, dm), await read(ben, dm), await read(cam, dm), await read(bot, dm)],
      [
        ['U2: hi ana', 'U1: hi ben'],
        ['U2: hi ana', 'U1: hi ben'],
        'channel_not_found',
        'channel_not_found',
      ],
    )
    const botDm = await opened(bot, 'U2')
    eq(
      'a person reaches their DM with the bot by its id',
      [await opened(ana, 'UBOT'), await opened(ben, 'UBOT')],
      ['D1', botDm],
    )
    const ims = async (token: string): Promise<string[]> =>
      ((await ask(token, 'conversations.list', { types: 'im' })).channels as Json[]).map(
        (c) => `${String(c.id)} ${String(c.user)}`,
      )
    const between = (user: string): string => `${String(dm)} ${user}`
    eq(
      'a DM names the person on its other side',
      [await ims(ana), await ims(ben), await ims(cam), await ims(bot)],
      [
        ['D1 UBOT', between('U2')],
        [between('U1'), `${String(botDm)} UBOT`],
        [],
        ['D1 U1', `${String(botDm)} U2`],
      ],
    )
    eq(
      'conversations.info names the other side too',
      ((await ask(ben, 'conversations.info', { channel: String(dm) })).channel as Json).user,
      'U1',
    )
    const booted = async (token: string): Promise<JsonValue> => {
      const reply = await ask(token, 'client.userBoot')
      return [...Object.values(reply.self as Json), ...(reply.ims as Json[]).map((im) => im.user!)]
    }
    eq(
      'client.userBoot is of the token holder',
      [await booted(ben), await booted(cam), await booted(bot), await booted(unnamed)],
      [
        ['U2', 'ben', 'U1', 'UBOT'],
        ['U3', 'cam'],
        ['UBOT', 'mirage-integ', 'U1', 'U2'],
        ['UBOT', 'mirage-integ', 'U1', 'U2'],
      ],
    )
    const found = async (token: string, query: string): Promise<JsonValue> =>
      ((await ask(token, 'search.messages', { query })).messages as Json).total!
    eq(
      'a DM is searched by its other side, and only by its people',
      [
        await found(ana, 'hi in:@ben'),
        await found(ben, 'hi in:@ana'),
        await found(cam, 'hi'),
        await found(`xoxp-${PEOPLE}`, 'hi'),
      ],
      [2, 2, 0, 0],
    )
    eq(
      'a DM is searched by the id of its other side as by the name',
      [
        await found(ana, 'hi in:@U2'),
        await found(ana, 'hi in:<@U2>'),
        await found(ana, 'hi in:<@U2|ben>'),
        await found(ana, 'hi in:@U3'),
        await found(ana, 'hi -in:@U2'),
        await found(ana, 'hi -in:<@U2>'),
        await found(ana, 'hi -in:<@U2|ben>'),
        await found(ana, 'hi from:@U2'),
        await found(ana, 'hi from:U2'),
        await found(ana, 'hi from:<@U2|ben>'),
        await found(ana, 'hi -from:<@U2|ben>'),
      ],
      [2, 2, 2, 0, 0, 0, 0, 1, 1, 1, 1],
    )
    eq(
      'a conversation is searched by its own id only as a mention',
      [
        await found(ana, 'hello in:<#C1>'),
        await found(ana, 'hello in:<#C1|x>'),
        await found(ana, 'hello in:<#C404>'),
        await found(ana, 'hello in:C1'),
        await found(ana, 'hello -in:<#C1>'),
        await found(ana, 'hello -in:<#C1|x>'),
        await found(ana, 'hello -in:C1'),
        await found(ana, `hi in:<#${String(dm)}>`),
        await found(ana, `hi -in:<#${String(dm)}>`),
        await found(ana, `hi -in:${String(dm)}`),
        await found(cam, `hi in:<#${String(dm)}>`),
      ],
      [1, 1, 0, 0, 0, 0, 1, 2, 0, 2, 0],
    )
    eq(
      'a label holds spaces',
      [
        await found(ana, 'hello in:<#C1|my channel>'),
        await found(ana, 'hello -in:<#C1|my channel>'),
        await found(ana, 'hi in:<@U2|ben smith>'),
        await found(ana, 'hi from:<@U2|ben smith>'),
        await found(ana, 'hi -from:<@U2|ben smith>'),
      ],
      [1, 0, 2, 1, 1],
    )
    const inOne = Number(await found(ana, 'in:<#C1>'))
    eq(
      'a search in several conversations finds what is in any there is',
      [
        await found(ana, `in:<#C1> in:<#${String(dm)}>`),
        await found(ana, 'in:@ben in:#general'),
        await found(ana, 'in:<#C404> in:#general'),
        await found(ana, 'in:#general in:<#C404>'),
        await found(ana, 'in:#general in:#nosuch'),
        await found(ana, 'in:#nosuch in:<#C404>'),
        await found(ana, 'in:#general -in:#general'),
      ],
      [inOne + 2, inOne + 2, inOne, inOne, inOne, 0, 0],
    )
    eq(
      'a # names only a channel, an @ only a person, and a bare name either',
      [
        ...[await found(ana, 'hi in:ben'), await found(ana, 'hi in:U2')],
        ...[await found(ana, 'hi in:#ben'), await found(ana, 'hi in:#U2')],
        ...[await found(ana, 'hello in:general'), await found(ana, 'hello in:@general')],
        ...[await found(ana, 'hi -in:ben'), await found(ana, 'hi -in:#ben')],
        ...[await found(ana, 'hello -in:general'), await found(ana, 'hello -in:@general')],
      ],
      [2, 2, 0, 0, 1, 0, 0, 2, 0, 1],
    )
    eq(
      'a search hit names a DM by its other side',
      (
        ((await ask(ben, 'search.messages', { query: 'hi' })).messages as Json).matches as Json[]
      ).map((m) => (m.channel as Json).name!),
      ['ana', 'ana'],
    )
    const botGroup = await opened(bot, 'U1,U2,U3')
    const group = await opened(ana, 'U2,U3')
    eq(
      'a group DM holds the person who opened it, apart from the bot group of the same people',
      [await opened(cam, 'U1,U2'), await opened(bot, 'U1,U2,U3'), group === botGroup],
      [group, botGroup, false],
    )
    const camBot = `${String(await opened(cam, 'UBOT'))} U3`
    eq(
      'the bot is in the conversations a person opens with it',
      [
        (await ims(bot)).includes(camBot),
        (await opened(ana, 'U2,UBOT')) === (await opened(bot, 'U1,U2')),
      ],
      [true, true],
    )
    await speak(ana, group, 'ours')
    await speak(bot, botGroup, 'ours')
    const named = async (token: string): Promise<string[]> =>
      (
        ((await ask(token, 'search.messages', { query: 'ours' })).messages as Json)
          .matches as Json[]
      ).map((m) => String((m.channel as Json).name))
    eq('groups of the same people have their own names', new Set(await named(ana)).size, 2)
    const self = await opened(ana, 'U1')
    await opened(ana, 'U1')
    eq('a DM with oneself is not the one with the bot', await ims(ana), [
      'D1 UBOT',
      between('U2'),
      `${String(self)} U1`,
    ])
    eq(
      'a person cannot open a DM with no one',
      (await send(ana, 'conversations.open', { users: 'U404' })).error,
      'user_not_found',
    )

    const greeting = { channel: dm, ts: toBen.ts! }
    const mark = { channel: dm, timestamp: toBen.ts!, name: 'eyes' }
    const asked = { channel: String(dm), ts: String(toBen.ts), timestamp: String(toBen.ts) }
    eq(
      'a person reads a thread of their DM',
      ((await ask(ben, 'conversations.replies', asked)).messages as Json[]).map((m) => m.text!),
      ['hi ben'],
    )
    eq(
      'someone outside a DM neither reads nor touches its messages',
      await results(
        [cam, bot].flatMap((token) => [
          ask(token, 'conversations.replies', asked),
          ask(token, 'reactions.get', asked),
          ask(token, 'pins.list', asked),
          send(token, 'chat.update', { ...greeting, text: 'x' }),
          send(token, 'chat.delete', greeting),
          send(token, 'reactions.add', mark),
          send(token, 'pins.add', mark),
          send(token, 'pins.remove', mark),
          speak(token, dm, 'x'),
        ]),
      ),
      Array<string>(18).fill('channel_not_found'),
    )
    eq(
      'the author alone edits a message',
      await results([
        send(ben, 'chat.update', { ...greeting, text: 'x' }),
        send(ana, 'chat.update', { channel: 'C1', ts: beep.ts!, text: 'x' }),
        send(bot, 'chat.update', { channel: 'C1', ts: hello.ts!, text: 'x' }),
        send(bot, 'chat.update', { channel: 'C1', ts: beep.ts!, text: 'boop' }),
      ]),
      ['cant_update_message', 'cant_update_message', 'cant_update_message', true],
    )
    const edited = await send(ana, 'chat.update', { ...greeting, text: 'hi Ben' })
    eq('an edit answers as its author', (edited.message as Json | undefined)?.user, 'U1')

    await send(ana, 'reactions.add', mark)
    eq(
      'a reaction is one per person',
      await results([send(ana, 'reactions.add', mark), send(ben, 'reactions.add', mark)]),
      ['already_reacted', true],
    )
    eq(
      'a reaction names who reacted',
      ((await ask(ben, 'reactions.get', asked)).message as Json).reactions!,
      [{ name: 'eyes', users: ['U1', 'U2'], count: 2 }],
    )
    await send(ben, 'pins.add', mark)
    const peopleDb = sim.runtime.pool.sql(PEOPLE)
    eq(
      'a pin keeps who pinned it',
      peopleDb
        .prepare('SELECT createdBy FROM Pin')
        .all()
        .map((row) => String(row.createdBy)),
      ['U2'],
    )

    eq(
      'the author alone deletes a message',
      await results([
        send(ben, 'chat.delete', greeting),
        send(ana, 'chat.delete', { channel: 'C1', ts: beep.ts! }),
        send(bot, 'chat.delete', { channel: 'C1', ts: hello.ts! }),
        send(ana, 'chat.delete', greeting),
      ]),
      ['cant_delete_message', 'cant_delete_message', 'cant_delete_message', true],
    )

    const share = async (token: string, channel: JsonValue): Promise<Json> => {
      const slot = await ask(token, 'files.getUploadURLExternal', {
        filename: 'a.txt',
        length: '2',
      })
      await fetch(String(slot.upload_url), { method: 'POST', body: 'hi' })
      const done = await send(token, 'files.completeUploadExternal', {
        files: [{ id: slot.file_id! }],
        channel_id: channel,
        initial_comment: 'a file',
      })
      return { ...done, id: slot.file_id! }
    }
    eq(
      'a file is shared only where its sender is',
      await results([share(cam, 'C2'), share(cam, dm), share(ana, 'C3')]),
      ['channel_not_found', 'channel_not_found', 'not_in_channel'],
    )
    const file = await share(ana, dm)
    eq('a file is shared by its sender', await read(ben, dm), ['U1: a file', 'U2: hi ana'])
    const fetched = async (token: string, id = file.id): Promise<number> =>
      (
        await fetch(`${sim.endpoint}/_run/${PEOPLE}/files/download/${String(id)}`, {
          headers: { Authorization: `Bearer ${token}` },
        })
      ).status
    eq(
      'a file in a DM downloads for its people',
      [await fetched(ben), await fetched(cam), await fetched(bot)],
      [200, 404, 404],
    )
    eq(
      'a file downloads for whoever sees one of its posts',
      [await fetched(cam, 'F1'), await fetched(cam, 'F2')],
      [200, 200],
    )
    eq(
      'a post in a channel that is gone shows its file to no one new',
      [await fetched(cam, 'F3'), await fetched(ana, 'F3'), await fetched(bot, 'F4')],
      [404, 200, 200],
    )

    const due = Math.floor(Date.now() / 1000) + 600
    const held = await send(ana, 'chat.scheduleMessage', {
      channel: 'U2',
      text: 'soon',
      post_at: due,
    })
    await send(bot, 'chat.scheduleMessage', { channel: 'C1', text: 'bot soon', post_at: due })
    eq(
      'a scheduled message is by its person',
      [held.channel!, held.message!],
      [dm, { type: 'message', user: 'U1', text: 'soon' }],
    )
    eq(
      'a person schedules only where they are',
      await results([
        send(cam, 'chat.scheduleMessage', { channel: dm, text: 'x', post_at: due }),
        send(ana, 'chat.scheduleMessage', { channel: 'C3', text: 'x', post_at: due }),
        send(cam, 'chat.scheduledMessages.list', { channel: dm }),
      ]),
      ['channel_not_found', 'not_in_channel', true],
    )
    eq(
      'the scheduled messages of a conversation are none for someone outside it',
      [
        (await send(cam, 'chat.scheduledMessages.list', { channel: dm })).scheduled_messages!,
        (await send(cam, 'chat.scheduledMessages.list', { channel: 'C404' })).error!,
      ],
      [[], 'invalid_channel'],
    )
    const planned = async (token: string): Promise<JsonValue> =>
      ((await send(token, 'chat.scheduledMessages.list', {})).scheduled_messages as Json[]).map(
        (m) => m.text!,
      )
    eq(
      'a token lists the messages it scheduled',
      [await planned(ana), await planned(ben), await planned(bot)],
      [['soon'], [], ['bot soon']],
    )
    const cancel = { channel: dm, scheduled_message_id: held.scheduled_message_id! }
    // A world may give several messages one id.
    const twin = peopleDb.prepare(
      'INSERT INTO Message (tenant, channelId, ts, userId, text, scheduledId, postAt, created, ' +
        "seq) VALUES (?, ?, ?, ?, 'twin', ?, 9999999999, 1, 901)",
    )
    for (const [i, [channel, user]] of [
      ['C1', 'U2'],
      ['C1', 'U1'],
      [String(dm), 'UBOT'],
    ].entries()) {
      twin.run(
        PEOPLE,
        channel!,
        `9999999999.00000${String(i)}`,
        user!,
        String(held.scheduled_message_id),
      )
    }
    eq(
      'a scheduled message is cancelled by its author alone',
      [
        (await send(ben, 'chat.deleteScheduledMessage', cancel)).error!,
        (await send(ana, 'chat.deleteScheduledMessage', cancel)).ok!,
      ],
      ['invalid_scheduled_message_id', true],
    )
    eq(
      'and no other of its id is',
      [await planned(ana), await planned(ben), await planned(bot)],
      [['twin'], ['twin'], ['bot soon', 'twin']],
    )
    await send(ana, 'chat.scheduleMessage', { channel: dm, text: 'now due', post_at: due })
    peopleDb.prepare('UPDATE Message SET postAt = 1 WHERE text = ?').run('now due')
    eq(
      'a scheduled message posts as its author',
      ((await read(ben, dm)) as string[])[0]!,
      'U1: now due',
    )
    peopleDb.exec(`INSERT INTO User (tenant, id, name, realName, email, seq)
      VALUES ('${PEOPLE}', 'UBOT', 'helper', '', '', 9)`)
    peopleDb.exec(`INSERT INTO Channel (tenant, id, name, kind, created, dmUserId, seq)
      VALUES ('${PEOPLE}', 'D9', '', 'im', 1, 'U404', 9)`)
    const own = await opened(bot, 'UBOT')
    eq(
      'a workspace may list its bot as a user',
      [
        await opened(bot, 'UBOT'),
        await read(`xoxp-${PEOPLE}.UBOT`, own),
        await ims(`xoxp-${PEOPLE}.UBOT`),
      ],
      [own, [], await ims(bot)],
    )
    eq('a token naming no one lists the DMs of the bot', await ims(unnamed), [...(await ims(bot))])
    eq(
      'a DM whose person has no user row is searched by their id',
      await (async () => {
        await speak(bot, 'D9', 'lonely')
        return await found(unnamed, 'lonely in:@U404')
      })(),
      1,
    )

    const quiet = await speak(cam, 'C3', 'before anyone joins')
    const wave = { channel: 'C3', timestamp: quiet.ts!, name: 'wave' }
    // Slack takes a write's arguments as JSON or as a form.
    const form = async (token: string, method: string, body: Record<string, string>) =>
      (await (
        await fetch(`${sim.endpoint}/_run/${PEOPLE}/api/${method}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: new URLSearchParams(body),
        })
      ).json()) as Json
    const tada = { channel: 'C1', timestamp: String(hello.ts), name: 'tada' }
    const tadas = async (): Promise<JsonValue> =>
      (((await ask(ana, 'reactions.get', tada)).message as Json).reactions as Json[] | undefined)
        ?.filter((r) => r.name === 'tada')
        .map((r) => [r.users!, r.count!]) ?? []
    await results([send(ana, 'reactions.add', tada), send(bot, 'reactions.add', tada)])
    eq(
      'a reaction is removed by the person who made it',
      [
        (await send(ben, 'reactions.remove', tada)).error!,
        (await send(ana, 'reactions.remove', tada)).ok!,
        await tadas(),
        (await send(ana, 'reactions.remove', tada)).error!,
        (await form(bot, 'reactions.remove', tada)).ok!,
        await tadas(),
        await found(ana, 'hello has::tada:'),
      ],
      ['no_reaction', true, [[['UBOT'], 1]], 'no_reaction', true, [], 0],
    )
    eq(
      'a reaction is removed from a message the caller sees',
      await results([
        send(ana, 'reactions.remove', { name: 'tada' }),
        send(ana, 'reactions.remove', { ...tada, channel: 'C4' }),
        send(ana, 'reactions.remove', { ...tada, timestamp: '1.000000' }),
        send(ana, 'reactions.remove', { ...tada, name: 'eyes' }),
        send(ana, 'reactions.remove', { ...tada, name: '' }),
      ]),
      [
        'no_item_specified',
        'channel_not_found',
        'message_not_found',
        'no_reaction',
        'invalid_name',
      ],
    )
    // slack-go sends the token as one more field of the form.
    const tokened = async (method: string, body: Record<string, string>): Promise<Json> =>
      (await (
        await fetch(`${sim.endpoint}/_run/${PEOPLE}/api/${method}`, {
          method: 'POST',
          body: new URLSearchParams({ token: ana, ...body }),
        })
      ).json()) as Json
    const slot = await tokened('files.getUploadURLExternal', { filename: 'f.txt', length: '2' })
    await fetch(String(slot.upload_url), { method: 'POST', body: 'hi' })
    const files = JSON.stringify([{ id: slot.file_id! }])
    eq(
      'a write that takes a form takes its token there too',
      await results([
        tokened('reactions.add', tada),
        tokened('reactions.remove', tada),
        tokened('files.completeUploadExternal', { files }),
      ]),
      [true, true, true],
    )
    const nobody = async (method: string): Promise<Json> =>
      (await (
        await fetch(`${sim.endpoint}/_run/${PEOPLE}/api/${method}?_tenant=${PEOPLE}`, {
          method: 'POST',
          body: new URLSearchParams({ token: '', ...tada }),
        })
      ).json()) as Json
    eq(
      'and is refused without one',
      await results(
        [
          'reactions.add',
          'reactions.remove',
          'conversations.create',
          'files.getUploadURLExternal',
          'files.completeUploadExternal',
        ].map(nobody),
      ),
      Array.from({ length: 5 }, () => 'not_authed'),
    )
    // As live Slack answered each on 2026-12-22.
    const refusals = async (method: string): Promise<JsonValue> =>
      await results(
        [
          {},
          { channel: 'C1', timestamp: tada.timestamp },
          { timestamp: tada.timestamp, name: 'tada' },
          { channel: 'C1', name: 'tada' },
          { channel: '', timestamp: '', name: '' },
          { ...tada, timestamp: '' },
          { ...tada, timestamp: '1.000000', name: '' },
          { ...tada, name: '' },
          { ...tada, name: ':tada:' },
        ].map((body) => send(ana, method, body)),
      )
    eq(
      'a reaction call says which argument is left out, blank or wrong',
      [await refusals('reactions.add'), await refusals('reactions.remove')],
      [
        [
          'invalid_arguments',
          'invalid_arguments',
          'invalid_arguments',
          'invalid_arguments',
          'channel_not_found',
          'bad_timestamp',
          'message_not_found',
          'invalid_name',
          'invalid_name',
        ],
        [
          'invalid_arguments',
          'invalid_arguments',
          'no_item_specified',
          'bad_timestamp',
          'channel_not_found',
          'bad_timestamp',
          'message_not_found',
          'invalid_name',
          'no_reaction',
        ],
      ],
    )
    // Slack's `users` may leave out some whom `count` counts, and a world may
    // list an emoji twice.
    const kept = beep.ts!
    const heldReactions = [
      { name: 'tada', users: ['U3'], count: 1 },
      { name: 'tada', users: ['U1'], count: 12 },
      { name: 'eyes', users: ['U2'], count: 5 },
    ]
    peopleDb
      .prepare('UPDATE Message SET reactionsJson = ? WHERE tenant = ? AND ts = ?')
      .run(JSON.stringify(heldReactions), PEOPLE, String(kept))
    const party = { channel: 'C1', timestamp: String(kept), name: 'tada' }
    eq(
      'a reaction moves its own count by one and no other',
      [
        (await send(ana, 'reactions.add', party)).error ?? null,
        (await send(ana, 'reactions.remove', party)).ok ?? null,
        (await send(cam, 'reactions.remove', party)).ok ?? null,
        (await send(ana, 'reactions.add', { ...party, name: 'eyes' })).ok ?? null,
        ((await ask(ana, 'reactions.get', party)).message as Json).reactions!,
      ],
      [
        'already_reacted',
        true,
        true,
        true,
        [
          { name: 'tada', users: [], count: 11 },
          { name: 'eyes', users: ['U2', 'U1'], count: 6 },
        ],
      ],
    )
    const uncounted = [
      { name: 'tada', users: ['U1', 'U2'] },
      { name: 'eyes', users: ['U2'] },
    ]
    peopleDb
      .prepare('UPDATE Message SET reactionsJson = ? WHERE tenant = ? AND ts = ?')
      .run(JSON.stringify(uncounted), PEOPLE, String(kept))
    eq(
      'a reaction whose row states no count counts its users',
      [
        ((await ask(ana, 'reactions.get', party)).message as Json).reactions!,
        (await send(ana, 'reactions.remove', party)).ok ?? null,
        (await send(ana, 'reactions.add', { ...party, name: 'eyes' })).ok ?? null,
        ((await ask(ana, 'reactions.get', party)).message as Json).reactions!,
      ],
      [
        [
          { name: 'tada', users: ['U1', 'U2'], count: 2 },
          { name: 'eyes', users: ['U2'], count: 1 },
        ],
        true,
        true,
        [
          { name: 'tada', users: ['U2'], count: 1 },
          { name: 'eyes', users: ['U2', 'U1'], count: 2 },
        ],
      ],
    )
    eq(
      'the bot reacts and lists files only in a channel it is in',
      await results([
        send(bot, 'reactions.add', wave),
        ask(bot, 'files.list', { channel: 'C3' }),
        ask(ana, 'files.list', { channel: 'C3' }),
      ]),
      ['not_in_channel', 'not_in_channel', true],
    )
    const join = async (token: string, channel: JsonValue): Promise<Json> =>
      await send(token, 'conversations.join', { channel })
    const quietAt = String(quiet.ts).split('.')
    const takenTs = `${quietAt[0]!}.${String(Number(quietAt[1]) + 1).padStart(6, '0')}`
    peopleDb
      .prepare(
        "INSERT INTO Message (tenant, channelId, ts, userId, text, seq) VALUES (?, 'C3', ?, 'U3', 'x', 0)",
      )
      .run(PEOPLE, takenTs)
    const broken = await join(ana, 'C3')
    peopleDb.prepare("DELETE FROM Message WHERE channelId = 'C3' AND ts = ?").run(takenTs)
    eq(
      'a join its history cannot say leaves the person out of the channel',
      [
        broken.ok === true,
        (await ask(ana, 'conversations.members', { channel: 'C3' })).members!,
        (await speak(ana, 'C3', 'x')).error!,
      ],
      [false, ['U3'], 'not_in_channel'],
    )
    peopleDb.exec(
      'CREATE TRIGGER full BEFORE UPDATE OF membersJson ON Channel ' +
        "BEGIN SELECT RAISE(ABORT, 'no room'); END",
    )
    const refusedJoin = await join(ana, 'C3')
    peopleDb.exec('DROP TRIGGER full')
    eq(
      'a join that cannot add the person says nothing in the history',
      [refusedJoin.ok === true, ((await read(ana, 'C3')) as string[])[0]!],
      [false, 'U3: before anyone joins'],
    )
    const joined = await join(ana, 'C3')
    eq(
      'a person joins a public channel, posts there, and its history says they joined',
      [
        (joined.channel as Json).id!,
        joined.warning ?? null,
        (await speak(ana, 'C3', 'made it')).ok!,
        ((await read(ana, 'C3')) as string[]).slice(0, 2),
        (await ask(ana, 'conversations.members', { channel: 'C3' })).members!,
      ],
      ['C3', null, true, ['U1: made it', 'U1: <@U1> has joined the channel'], ['U3', 'U1']],
    )
    const again = await join(ana, 'C3')
    eq(
      'joining a channel twice warns and changes nothing',
      [
        again.ok!,
        again.warning!,
        again.response_metadata!,
        ((await read(ana, 'C3')) as string[])[0]!,
        (await ask(ana, 'conversations.members', { channel: 'C3' })).members!,
      ],
      [
        true,
        'already_in_channel',
        { warnings: ['already_in_channel'] },
        'U1: made it',
        ['U3', 'U1'],
      ],
    )
    await join(bot, 'C3')
    eq(
      'the bot joins a channel and is in it from then on',
      [
        ...((await results([
          speak(bot, 'C3', 'beep'),
          send(bot, 'reactions.add', wave),
        ])) as string[]),
        (await ask(bot, 'conversations.members', { channel: 'C3' })).members!,
      ],
      [true, true, ['U3', 'U1']],
    )
    peopleDb.prepare("UPDATE Channel SET isArchived = 1 WHERE id = 'C3'").run()
    eq(
      'only a public channel there is, and not archived, is joined, though an archived one is reacted in',
      await results([
        join(ana, 'C4'),
        join(cam, dm),
        join(ana, 'C404'),
        join(ana, dm),
        join(ben, 'C3'),
        send(ana, 'conversations.join', {}),
        send(ana, 'reactions.add', { ...wave, name: 'eyes' }),
      ]),
      [
        'channel_not_found',
        'channel_not_found',
        'channel_not_found',
        'method_not_supported_for_channel_type',
        'is_archived',
        'invalid_arguments',
        true,
      ],
    )
    const create = async (token: string, body: Json): Promise<Json> =>
      await send(token, 'conversations.create', body)
    const launch = await create(ana, { name: 'launch-2' })
    const channel = (launch.channel ?? {}) as Json
    eq(
      'a person creates a public channel and is in it, as its history says',
      [
        launch.error ?? null,
        ...['name', 'is_private', 'is_member', 'creator', 'num_members', 'created'].map(
          (k) => channel[k]!,
        ),
        (await ask(ana, 'conversations.members', { channel: String(channel.id) })).members!,
        await read(ben, channel.id!),
        (await speak(ana, channel.id!, 'first')).ok!,
        (await speak(ben, channel.id!, 'x')).error!,
      ],
      [
        null,
        'launch-2',
        false,
        true,
        'U1',
        1,
        1775000000,
        ['U1'],
        ['U1: <@U1> has joined the channel'],
        true,
        'not_in_channel',
      ],
    )
    const hush = await form(ana, 'conversations.create', { name: 'hush', is_private: 'true' })
    const hushed = String(((hush.channel ?? {}) as Json).id)
    eq(
      'a private channel is found by its creator alone',
      [
        ((hush.channel ?? {}) as Json).is_private!,
        ...((await results(
          [ana, ben, bot].map((t) => ask(t, 'conversations.info', { channel: hushed })),
        )) as string[]),
      ],
      [true, true, 'channel_not_found', 'channel_not_found'],
    )
    const secret = [
      await create(ana, { name: 'secret-json', is_private: true }),
      await form(ana, 'conversations.create', { name: 'secret-form', is_private: '1' }),
      await tokened('conversations.create', { name: 'secret-token', is_private: '1' }),
    ]
    eq(
      'a channel is private however the call says so',
      secret.map((made) => (made.channel as Json).is_private!),
      [true, true, true],
    )
    const beeps = ((await create(bot, { name: 'beeps' })).channel ?? {}) as Json
    eq(
      'the bot posts in a channel it creates, and a person outside does not',
      await results([speak(bot, beeps.id!, 'beep'), speak(ana, beeps.id!, 'x')]),
      [true, 'not_in_channel'],
    )
    eq(
      'a channel name follows the rules of Slack',
      await results(
        ['', 'a'.repeat(81), 'Launch', 'a b', 'a.b', '--_', 'launch-2', 'hush', 'quiet'].map(
          (name) => create(ben, { name }),
        ),
      ),
      [
        'invalid_name_required',
        'invalid_name_maxlength',
        'invalid_name_specials',
        'invalid_name_specials',
        'invalid_name_specials',
        'invalid_name_punctuation',
        'name_taken',
        'name_taken',
        'name_taken',
      ],
    )
    const addRows = async (rows: Json): Promise<Response> =>
      await fetch(`${sim.endpoint}/_run/${PEOPLE}/_world/rows`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bot}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(rows),
      })
    const addUsers = (users: Json[]): Promise<Response> => addRows({ users })
    const taken = `CNEW${String(Number(String(beeps.id).slice(4)) + 1)}`
    eq(
      'a row may hold any channel id',
      (await addRows({ channels: [{ id: taken, name: 'held', kind: 'channel', created: 1 }] }))
        .status,
      200,
    )
    eq(
      'and a new channel, its name as long as may be, takes a free one',
      (await create(ana, { name: 'a'.repeat(80) })).ok ?? null,
      true,
    )
    eq(
      'a name is needed, and its letters may be of any script',
      await results(
        [{}, ...['café-日本-2', 'サーバー', '佐々木', 'ทั่วๆไป'].map((name) => ({ name }))].map(
          (body) => create(ben, body),
        ),
      ),
      ['invalid_arguments', true, true, true, true],
    )
    const dee = { id: 'U7', name: 'dee', realName: 'Dee Lin', email: 'dee@x.com' }
    await addUsers([{ ...dee, displayName: 'Dee', tz: 'America/Los_Angeles', isAdmin: true }])
    const who = async (user: string): Promise<Json> =>
      (await ask(bot, 'users.info', { user })).user as Json
    const deeNow = await who('U7')
    const summer = deeNow.tz_label === 'Pacific Daylight Time'
    eq(
      'a user says their display name, time zone and whether they are an admin',
      [
        (deeNow.profile as Json).display_name!,
        deeNow.name!,
        deeNow.tz!,
        deeNow.tz_label!,
        deeNow.tz_offset!,
        deeNow.is_admin!,
      ],
      [
        'Dee',
        'dee',
        'America/Los_Angeles',
        summer ? 'Pacific Daylight Time' : 'Pacific Standard Time',
        summer ? -25200 : -28800,
        true,
      ],
    )
    const anaNow = await who('U1')
    eq(
      'a user whose row states none of them has an empty name, no zone and no rights',
      [(anaNow.profile as Json).display_name!, anaNow.tz ?? null, anaNow.is_admin!],
      ['', null, false],
    )
    eq(
      'a row with a zone there is none of is refused',
      [
        (await addUsers([{ ...dee, id: 'U8', tz: 'Mars/Base' }])).status,
        (await ask(bot, 'users.info', { user: 'U8' })).error!,
      ],
      [400, 'user_not_found'],
    )
    // As live Slack links a thread's first message and its replies, 2026-12-22.
    const threadLinks = async (query: string): Promise<JsonValue> =>
      (
        ((await ask(ana, 'search.messages', { query, sort_dir: 'asc' })).messages as Json)
          .matches as Json[]
      ).map((m) => new URL(String(m.permalink)).search)
    const root = String((await speak(ana, 'C1', 'rootword')).ts)
    const alone = await threadLinks('rootword')
    await send(ben, 'chat.postMessage', { channel: 'C1', text: 'rootword too', thread_ts: root })
    eq(
      "a permalink names its thread, once there is one, for the thread's first message too",
      [alone, await threadLinks('rootword'), await threadLinks('rootword from:<@U1>')],
      [[''], [`?thread_ts=${root}`, `?thread_ts=${root}`], [`?thread_ts=${root}`]],
    )
    const linkTo = async (token: string, channel: JsonValue, ts: JsonValue): Promise<JsonValue> => {
      const at = { channel: String(channel), message_ts: String(ts) }
      const reply = await form(token, 'chat.getPermalink', at)
      return reply.permalink ?? reply.error!
    }
    const pathOf = (ts: JsonValue): string => `p${String(ts).replace('.', '')}`
    const plain = (await speak(ana, 'C1', 'permaword')).ts!
    const archive = `https://${PEOPLE}.slack.com/archives/C1`
    eq(
      'a permalink answers its channel and the link a search gives',
      [
        await form(ana, 'chat.getPermalink', { channel: 'C1', message_ts: String(plain) }),
        (
          ((await ask(ana, 'search.messages', { query: 'permaword' })).messages as Json)
            .matches as Json[]
        )[0]!.permalink!,
      ],
      [
        { ok: true, channel: 'C1', permalink: `${archive}/${pathOf(plain)}` },
        `${archive}/${pathOf(plain)}`,
      ],
    )
    const answered = (
      await send(ben, 'chat.postMessage', { channel: 'C1', text: 'yes', thread_ts: plain })
    ).ts!
    const inThread = `?thread_ts=${String(plain)}&cid=C1`
    eq(
      'a permalink into a thread names the thread and the channel, for its first message too',
      [await linkTo(ana, 'C1', answered), await linkTo(ana, 'C1', plain)],
      [`${archive}/${pathOf(answered)}${inThread}`, `${archive}/${pathOf(plain)}${inThread}`],
    )
    const hidden = (await speak(ana, 'C2', 'between us')).ts!
    const aside = (await speak(ana, dm, 'just you')).ts!
    eq(
      'a permalink is for who sees the conversation, and a public channel needs no joining',
      [
        await linkTo(ben, 'C2', hidden),
        await linkTo(ben, dm, aside),
        await linkTo(cam, 'C2', hidden),
        await linkTo(cam, dm, aside),
        await linkTo(bot, dm, aside),
        await linkTo(cam, 'C404', hidden),
        await linkTo(ana, 'C3', '1.000000'),
      ],
      [
        `https://${PEOPLE}.slack.com/archives/C2/${pathOf(hidden)}`,
        `https://${PEOPLE}.slack.com/archives/${String(dm)}/${pathOf(aside)}`,
        ...Array<string>(4).fill('channel_not_found'),
        'message_not_found',
      ],
    )
    const lookup = async (email: string): Promise<JsonValue> => {
      const reply = await form(ana, 'users.lookupByEmail', { email })
      return reply.error ?? (reply.user as Json).id!
    }
    await addUsers([
      { id: 'U8', name: 'old dee', realName: 'Old Dee', email: 'gone@x.com', deleted: true },
      { id: 'U9', name: 'was eve', realName: 'Was Eve', email: 'eve@x.com', deleted: true },
      { id: 'UA', name: 'eve', realName: 'Eve', email: 'eve@x.com' },
    ])
    eq(
      'an email finds its active user, in any letter case, and never a deactivated one',
      [
        await lookup('dee@x.com'),
        await lookup('Dee@X.com'),
        await lookup('eve@x.com'),
        await lookup('gone@x.com'),
        await lookup('nobody@x.com'),
      ],
      ['U7', 'U7', 'UA', 'users_not_found', 'users_not_found'],
    )
    eq(
      'a user found by email is the one users.info answers',
      (await form(ana, 'users.lookupByEmail', { email: 'dee@x.com' })).user!,
      await who('U7'),
    )
    const lacking = (...names: string[]): Json => ({
      ok: false,
      error: 'invalid_arguments',
      response_metadata: {
        messages: names.map((name) => `[ERROR] missing required field: ${name}`),
      },
    })
    // As live Slack answers both, 2026-12-31.
    eq(
      'every missing argument is named, a JSON body holds none, and an empty one is not found',
      [
        await form(ana, 'chat.getPermalink', { message_ts: String(plain) }),
        await form(ana, 'chat.getPermalink', { channel: 'C404' }),
        await form(ana, 'chat.getPermalink', {}),
        await send(ana, 'chat.getPermalink', { channel: 'C1', message_ts: plain }),
        await linkTo(ana, '', plain),
        await linkTo(ana, 'C1', ''),
        await form(ana, 'users.lookupByEmail', {}),
        await send(ana, 'users.lookupByEmail', { email: 'dee@x.com' }),
        await lookup(''),
      ],
      [
        lacking('channel'),
        lacking('message_ts'),
        lacking('channel', 'message_ts'),
        lacking('channel', 'message_ts'),
        'channel_not_found',
        'message_not_found',
        lacking('email'),
        lacking('email'),
        'users_not_found',
      ],
    )
    const boss = `xoxp-${PEOPLE}.U7`
    const theirs = await speak(ben, 'C1', 'by ben')
    const direct = await speak(ben, await opened(ben, 'U7'), 'to dee')
    const postOf = (said: Json): Json => ({ channel: said.channel!, ts: said.ts! })
    eq(
      'an admin deletes what others posted, though not in a DM, and edits none of it',
      await results([
        send(ana, 'chat.delete', postOf(theirs)),
        send(boss, 'chat.update', { ...postOf(theirs), text: 'x' }),
        send(boss, 'chat.delete', postOf(direct)),
        send(boss, 'chat.delete', { channel: hushed, ts: '1.000000' }),
      ]),
      ['cant_delete_message', 'cant_update_message', 'cant_delete_message', 'channel_not_found'],
    )
    eq(
      'an admin deletes a post only in a channel they are in',
      await (async () => [
        (await send(boss, 'chat.delete', postOf(theirs))).error ?? null,
        (await join(boss, 'C1')).ok!,
        (await send(boss, 'chat.delete', postOf(theirs))).ok!,
      ])(),
      ['cant_delete_message', true, true],
    )
    peopleDb
      .prepare(
        'INSERT INTO Channel (tenant, id, name, kind, created, membersJson, seq) ' +
          "VALUES (?, 'G9', 'mpdm-ben--dee-1', 'mpim', 1, ?, 900)",
      )
      .run(PEOPLE, JSON.stringify(['U2', 'U7']))
    eq(
      'and in a group DM they are in',
      (await send(boss, 'chat.delete', postOf(await speak(ben, 'G9', 'to both')))).ok ?? null,
      true,
    )
    const pinned = await speak(ben, 'G9', 'to pin')
    const pin = { channel: 'G9', timestamp: String(postOf(pinned).ts) }
    eq(
      'a deleted message takes its pin with it',
      [
        (await send(ben, 'pins.add', pin)).ok ?? null,
        (await send(ben, 'chat.delete', postOf(pinned))).ok ?? null,
        peopleDb.prepare("SELECT ts FROM Pin WHERE channelId = 'G9'").all().length,
      ],
      [true, true, 0],
    )
    const itself = (await ask(bot, 'users.info', { user: 'UBOT' })).user as Json
    eq('the bot is no admin and not deleted', [itself.is_admin!, itself.deleted!], [false, false])
    // A world whose own clock says when now is: posts, joins, scheduled messages
    // and `during:` all follow it.
    const clocked = async (path: string, body: Json, token = `xoxp-${CLOCK}.U1`): Promise<Json> => {
      const response = await fetch(`${sim.endpoint}/_run/${CLOCK}/${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      return (await response.json()) as Json
    }
    const restart = async (epoch?: string): Promise<void> => {
      await clocked('reset', {
        tenants: [CLOCK],
        ...(epoch === undefined ? {} : { epoch }),
        world: {
          tables: {
            users: [
              { id: 'U1', name: 'ana', realName: 'Ana', email: '', tz: 'Europe/London' },
              { id: 'U2', name: 'ben', realName: 'Ben', email: '', tz: 'Asia/Kolkata' },
            ],
            channels: [
              { id: 'C1', name: 'general', kind: 'channel', created: 1, membersJson: ['U1'] },
              { id: 'C2', name: 'quiet', kind: 'channel', created: 1 },
            ],
            messages: [
              { channelId: 'C1', ts: `${String(NOON)}.000001`, userId: 'U1', text: 'seeded' },
              {
                channelId: 'C2',
                ts: `${String(NOON + 9000)}.000002`,
                userId: 'U2',
                text: 'waiting',
                scheduledId: 'Q2',
                postAt: NOON + 9000,
              },
            ],
          },
        },
      })
    }
    const at12 = async (path: string, body: Json): Promise<JsonValue> => {
      const reply = await clocked(`api/${path}`, body)
      return reply.error ?? Math.floor(Number(reply.ts))
    }
    const seen12 = async (): Promise<JsonValue[]> =>
      ((await clocked('api/conversations.history?channel=C1', {})).messages as Json[]).map(
        (m) => m.text!,
      )
    const search12 = async (query: string, token?: string): Promise<JsonValue[]> => {
      const form = new URLSearchParams({ query }).toString()
      const found = (await clocked(`api/search.messages?${form}`, {}, token)).messages as Json
      return (found.matches as Json[]).map((m) => m.text!)
    }
    await restart()
    eq(
      'a post is stamped from the fixed base when no world sets a clock',
      await at12('chat.postMessage', { channel: 'C1', text: 'unclocked' }),
      1775000000,
    )
    await restart()
    await clocked('_world/clock', { now: new Date(NOON * 1000).toISOString() })
    const first12 = await clocked('api/chat.postMessage', { channel: 'C1', text: 'posted' })
    const late = Number(first12.ts) - NOON
    check('a post is stamped by the running clock', late > 0 && late < 5, String(first12.error))
    eq(
      'the clock says when a scheduled message is due',
      [
        await at12('chat.scheduleMessage', { channel: 'C1', text: 'past', post_at: NOON - 1 }),
        (
          await clocked('api/chat.scheduleMessage', {
            channel: 'C1',
            text: 'due',
            post_at: NOON + 3600,
          })
        ).ok!,
        await seen12(),
        ((await clocked('api/chat.scheduledMessages.list', {})).scheduled_messages as Json[])
          .length,
      ],
      ['time_in_past', true, ['posted', 'seeded'], 1],
    )
    const pending = await clocked('api/chat.scheduleMessage', {
      channel: 'C1',
      text: 'pending',
      thread_ts: first12.ts!,
      post_at: NOON + 3600,
    })
    const thread12 = await clocked(
      `api/conversations.replies?channel=C1&ts=${String(first12.ts)}`,
      {},
    )
    const newest = (await clocked('api/conversations.history?channel=C1', {})).messages as Json[]
    const undone = { channel: 'C1', scheduled_message_id: pending.scheduled_message_id! }
    eq(
      'until then it is in no search or thread, and can be taken back',
      [
        await search12('pending'),
        (thread12.messages as Json[]).length,
        newest[0]!.reply_count ?? null,
        (await clocked('api/chat.deleteScheduledMessage', undone)).ok ?? null,
      ],
      [[], 1, null, true],
    )
    // C2's `waiting` is due by the time these tests run, though not by the world's.
    const later12 = `${String(NOON + 9000)}.000002`
    const item = { channel: 'C2', timestamp: later12, name: 'tada' }
    const early: JsonValue[] = []
    for (const [method, body] of [
      ['chat.update', { channel: 'C2', ts: later12, text: 'x' }],
      ['chat.delete', { channel: 'C2', ts: later12 }],
      ['reactions.add', item],
      ['pins.add', item],
      [`reactions.get?channel=C2&timestamp=${later12}`, {}],
      [`conversations.replies?channel=C2&ts=${later12}`, {}],
    ] as [string, Json][]) {
      early.push((await clocked(`api/${method}`, body)).error ?? null)
    }
    eq('nor does any call by its ts find it', early, [
      ...Array.from({ length: 5 }, () => 'message_not_found'),
      'thread_not_found',
    ])
    await clocked('_world/clock', { now: new Date((NOON + 3600) * 1000).toISOString() })
    await clocked('api/chat.postMessage', { channel: 'C1', text: 'beside' })
    eq('a scheduled message appears once the clock reaches it', await seen12(), [
      'beside',
      'due',
      'posted',
      'seeded',
    ])
    eq(
      'a date no one can read finds nothing, not everything',
      [(await search12('during:zzz')).length, (await search12('on:today')).length],
      [0, 4],
    )
    eq(
      'a search reads its days off the clock',
      [(await search12('on:2024-02-10')).length, (await search12('during:february')).length],
      [4, 4],
    )
    await clocked('api/conversations.join', { channel: 'C2' })
    const joinedAt = (
      (await clocked('api/conversations.history?channel=C2', {})).messages as Json[]
    )[0]!
    check('a join is stamped by the clock', Number(joinedAt.ts) - NOON < 3610)
    const slot12 = await clocked('api/files.getUploadURLExternal?filename=a.txt&length=2', {})
    await fetch(String(slot12.upload_url), { method: 'POST', body: 'hi' })
    const sent12 = { files: [{ id: slot12.file_id! }], channel_id: 'C1' }
    await clocked('api/files.completeUploadExternal', sent12)
    const file12 = ((await clocked('api/files.list', {})).files as Json[])[0]!
    const made12 = (await clocked('api/conversations.create', { name: 'made' })).channel as Json
    const opening = (await clocked(`api/conversations.history?channel=${String(made12.id)}`, {}))
      .messages as Json[]
    const late12 = [file12.timestamp!, made12.created!, opening[0]!.ts!].map(
      (at) => Number(at) - NOON - 3600,
    )
    check(
      'an upload, a new channel and its first message are stamped by the clock',
      late12.every((after) => after >= 0 && after < 60),
      late12.join(),
    )
    // Eight in the evening in London, where ana is, is past one in Kolkata, where ben is.
    await restart(new Date((NOON + 8 * 3600) * 1000).toISOString())
    await clocked('api/chat.postMessage', { channel: 'C1', text: 'late' })
    const days = ['on:2024-02-10', 'on:2024-02-11', 'on:today', 'on:yesterday']
    const seenOn = async (token: string): Promise<JsonValue[]> => {
      const seen: JsonValue[] = []
      for (const day of days) seen.push((await search12(`late ${day}`, token)).length)
      return seen
    }
    eq(
      'a message of one evening is of the next day to a person further east',
      [await seenOn(`xoxp-${CLOCK}.U1`), await seenOn(`xoxp-${CLOCK}.U2`)],
      [
        [1, 0, 1, 0],
        [0, 1, 1, 0],
      ],
    )
    await restart(new Date(NOON * 1000).toISOString())
    const pinnedTs = [
      await at12('chat.postMessage', { channel: 'C1', text: 'one' }),
      (await seen12()).length,
      await at12('chat.postMessage', { channel: 'C1', text: 'two' }),
    ]
    eq('an epoch sets the clock, a second on at each post and no read', pinnedTs, [
      NOON + 1,
      2,
      NOON + 2,
    ])
    const zoneAt = async (iso: string): Promise<JsonValue[]> => {
      await clocked('_world/clock', { now: iso })
      const user = (await clocked('api/users.info?user=U1', {})).user as Json
      const all = (await clocked('api/users.list', {})).members as Json[]
      return [user.tz_label!, user.tz_offset!, ...all.map((u) => u.tz_offset!)]
    }
    eq(
      'the clock decides daylight saving',
      [await zoneAt('2024-02-10T12:00:00Z'), await zoneAt('2024-07-10T12:00:00Z')],
      [
        ['Greenwich Mean Time', 0, 0, 19800],
        ['British Summer Time', 3600, 3600, 19800],
      ],
    )
    await restart()
    await clocked('_world/clock', { now: new Date((NOON - 60) * 1000).toISOString() })
    const onto = { channel: 'C1', text: 'same second', post_at: NOON }
    eq(
      'a message scheduled for the second another one holds takes a ts and an id no other has',
      (await clocked('api/chat.scheduleMessage', onto)).scheduled_message_id ?? null,
      'Q3',
    )
    await clocked('_world/clock', { now: new Date((NOON + 60) * 1000).toISOString() })
    eq('and both are there once it is due', await seen12(), ['same second', 'seeded'])
    passed('slack')
  } finally {
    await sim.close()
  }
}

await main()
