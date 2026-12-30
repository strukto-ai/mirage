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

import { loadFixture } from '../../engine/fixture.ts'
import { arr, obj, str } from '../../engine/index.ts'
import type { JsonValue } from '../../engine/index.ts'
import { fixtures } from '../../paths.ts'
import { eq, passed, serving, simOf } from '../../testkit.ts'

type Obj = Record<string, JsonValue>

const REALM = '9130000000000001'
const EPOCH = '2026-06-30T18:00:00Z'
const ref = (value: string): Obj => ({ value })

let endpoint = ''

interface Answer {
  status: number
  body: Obj
}

async function call(method: string, path: string, body?: JsonValue, token = 'simworld-default') {
  const response = await fetch(`${endpoint}${path}`, {
    method,
    headers: { ...(token === '' ? {} : { authorization: `Bearer ${token}` }) },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  })
  return { status: response.status, body: obj((await response.json()) as JsonValue) }
}

const api = (method: string, path: string, body?: JsonValue): Promise<Answer> =>
  call(method, `/v3/company/${REALM}${path}`, body)

async function reset(more: Obj = { fixture: 'v1' }): Promise<void> {
  const { status } = await call('POST', '/reset', { epoch: EPOCH, ...more })
  if (status !== 200) throw new Error(`reset answered ${String(status)}`)
}

// The code, element and detail of a refusal, or its status if it wasn't one.
function fault({ status, body }: Answer): JsonValue {
  const one = obj(arr(obj(body.Fault).Error)[0])
  return status === 400
    ? [one.code ?? null, one.element ?? null, one.Detail ?? null]
    : `answered ${String(status)}`
}

function codeOf(answer: Answer): string {
  return String(arr(fault(answer))[0] ?? fault(answer))
}

async function post(kind: string, body: Obj, query = ''): Promise<Obj> {
  const answer = await api('POST', `/${kind}${query}`, body)
  if (answer.status !== 200) throw new Error(`${kind}: ${JSON.stringify(answer.body)}`)
  return obj(Object.entries(answer.body).find(([key]) => key !== 'time')?.[1])
}

async function get(kind: string, id: string): Promise<Obj> {
  const { body } = await api('GET', `/${kind}/${id}`)
  return obj(Object.entries(body).find(([key]) => key !== 'time')?.[1])
}

const ask = (sql: string): Promise<Answer> => api('GET', `/query?query=${encodeURIComponent(sql)}`)

// One property of every row a query answers.
async function listed(sql: string, name = 'Id'): Promise<JsonValue> {
  const answer = await ask(sql)
  if (answer.status !== 200) return fault(answer)
  const rows = Object.values(obj(answer.body.QueryResponse)).find((value) => Array.isArray(value))
  return arr(rows).map((row) => obj(row)[name] ?? null)
}

async function firstOf(sql: string): Promise<Obj> {
  return obj(arr(Object.values(obj((await ask(sql)).body.QueryResponse))[0])[0])
}

// A report as lines of its cells, nested rows after their header.
function lines(rows: JsonValue): string[] {
  const text = (cells: JsonValue): string =>
    arr(cells)
      .map((one) => str(obj(one).value))
      .join('|')
  return arr(obj(rows).Row).flatMap((one) => {
    const row = obj(one)
    return [
      ...(row.Header === undefined ? [] : [text(obj(row.Header).ColData ?? [])]),
      ...(row.ColData === undefined ? [] : [text(row.ColData)]),
      ...lines(row.Rows ?? {}),
      ...(row.Summary === undefined ? [] : [text(obj(row.Summary).ColData ?? [])]),
    ]
  })
}

async function report(path: string): Promise<string[]> {
  const answer = await api('GET', `/reports/${path}`)
  if (answer.status !== 200) return [JSON.stringify(fault(answer))]
  return lines(answer.body.Rows ?? {})
}

function amountOf(report: string[], label: string): string {
  return (
    report
      .find((line) => line.startsWith(`${label}|`))
      ?.split('|')
      .at(-1) ?? 'none'
  )
}

// Whatever was just written, every statement of the books still agrees: the
// sheet balances, and what is owed is the same by account, by entry, by name
// and by age.
async function agrees(after: string): Promise<void> {
  const sheet = await report('BalanceSheet?start_date=2026-01-01&end_date=2026-12-31')
  eq(
    `${after}: the balance sheet balances`,
    amountOf(sheet, 'TOTAL ASSETS'),
    amountOf(sheet, 'TOTAL LIABILITIES AND EQUITY'),
  )
  for (const [group, balance, aged, txn, party, payer] of [
    ['Accounts Receivable', 'CustomerBalance', 'AgedReceivables', 'Invoice', 'Customer', 'Payment'],
    ['Accounts Payable', 'VendorBalance', 'AgedPayables', 'Bill', 'Vendor', 'BillPayment'],
  ] as const) {
    const account = amountOf(sheet, `Total ${group}`)
    const date = '?report_date=2026-12-31'
    const rows = async (kind: string): Promise<Obj[]> => {
      const { body } = await ask(`select * from ${kind} maxresults 1000`)
      return arr(obj(body.QueryResponse)[kind]).map(obj)
    }
    // What is still owed, less what payments have left over. A sub-customer's
    // balance is also in its parent's, so names can't simply be summed.
    const owed = (await rows(txn)).reduce((sum, row) => sum + Number(row.Balance), 0)
    const left = (await rows(payer)).reduce(
      (sum, row) =>
        arr(row.Line).reduce(
          (rest: number, line) => rest - Number(obj(line).Amount),
          sum + Number(row.TotalAmt),
        ),
      0,
    )
    const open = owed - left
    const want = account === 'none' ? '0.00' : account
    const total = async (name: string): Promise<string> => {
      const found = amountOf(await report(`${name}${date}`), 'TOTAL')
      return found === 'none' ? '0.00' : found
    }
    eq(
      `${after}: ${party} balances agree`,
      [await total(balance), await total(aged), open.toFixed(2)],
      [want, want, want],
    )
  }
}

const sale = (item: string, Qty: number, UnitPrice: number): Obj => ({
  Amount: Math.round(Qty * UnitPrice * 100) / 100,
  DetailType: 'SalesItemLineDetail',
  SalesItemLineDetail: { ItemRef: ref(item), Qty, UnitPrice },
})
const expense = (account: string, Amount: number): Obj => ({
  Amount,
  DetailType: 'AccountBasedExpenseLineDetail',
  AccountBasedExpenseLineDetail: { AccountRef: ref(account) },
})
const paying = (id: string, Amount: number, TxnType = 'Invoice'): Obj => ({
  Amount,
  LinkedTxn: [{ TxnId: id, TxnType }],
})
const versionOf = async (kind: string, id: string): Promise<JsonValue> =>
  (await get(kind, id)).SyncToken ?? null

async function requests(): Promise<void> {
  await reset()
  const path = `/v3/company/${REALM}/companyinfo/${REALM}`
  const missing = await call('GET', path, undefined, '')
  eq(
    'no token is refused',
    [
      missing.status,
      obj(missing.body.fault).type ?? null,
      obj(arr(obj(missing.body.fault).error)[0]).detail ?? null,
    ],
    [401, 'AUTHENTICATION', ''],
  )
  const other = await call('GET', '/v3/company/1/companyinfo/1')
  eq("another company's path is refused", other.status, 403)
  const info = await get('companyinfo', REALM)
  eq(
    'the company is read by its realm',
    [info.CompanyName ?? null, info.Id ?? null],
    ['Fernhill Gardens', '1'],
  )
  eq('a path of no endpoint', codeOf(await api('GET', '/invoice/103/pdf')), '500')
  eq('a body that is no JSON', codeOf(await api('POST', '/customer', '{')), '2010')
  eq(
    'an unknown field',
    fault(await api('POST', '/customer', { DisplayName: 'A', Colour: 'red' })),
    [
      '2010',
      null,
      'Property Name:failed to parse json object; a property specified is unsupported or invalid',
    ],
  )
  eq('a kind that is only read', codeOf(await api('POST', '/term', { Name: 'Net 5' })), '500')
  eq('preferences', obj(obj((await api('GET', '/preferences')).body.Preferences).ReportPrefs), {
    ReportBasis: 'Accrual',
  })
  const { body } = await api('GET', '/customer/1')
  eq('an answer states its time in the company zone', body.time, '2026-06-30T11:00:09.000-07:00')

  const unsupportedId = (kind: string): string =>
    `Operation operation could not find resource for entity ${kind} is not supported.`
  const badProperty = 'Request has invalid or unsupported property'
  const inactive =
    "Object Not Found : Something you're trying to use has been made inactive. Check the fields with accounts, customers, items, vendors or employees."
  for (const [path, code, element, detail] of [
    ['invoice/9999', '610', '', inactive],
    ['item/-1', '610', '', inactive],
    ['term/9999', '610', '', inactive],
    ['account/9999', '610', null, 'Object Not Found : {0}'],
    ['customer/9999', '2010', null, badProperty],
    ['vendor/abc', '2010', null, badProperty],
    ['invoice/abc', '2030', 'Id', 'Id should be a valid number. Supplied value:abc'],
    ['bill/1.5', '2030', 'Id', 'Id should be a valid number. Supplied value:1.5'],
    ['customer/1.5', '500', null, unsupportedId('customer')],
    ['vendor/-1', '500', null, unsupportedId('vendor')],
    ['account/abc', '500', null, unsupportedId('account')],
    ['term/-1', '500', null, unsupportedId('term')],
    ['estimate/1', '500', null, 'Operation estimate is not supported.'],
  ] as [string, string, string | null, string][])
    eq(`nothing at ${path}`, fault(await api('GET', `/${path}`)), [code, element, detail])
  const SalesTermRef = ref('3')
  const billed = await post('bill', {
    VendorRef: ref('8'),
    SalesTermRef,
    Line: [expense('14', 1)],
  })
  const invoiced = await post('invoice', {
    CustomerRef: ref('1'),
    SalesTermRef,
    Line: [sale('1', 1, 75)],
  })
  eq(
    "an invoice names its terms, and a bill doesn't",
    [invoiced.SalesTermRef ?? null, billed.SalesTermRef ?? null],
    [{ value: '3', name: 'Net 30' }, SalesTermRef],
  )
  eq('a path is in lower case', codeOf(await api('GET', '/Account/1')), '500')
}

const EQUALITIES = ['"="', '"!="', '"="', '"!="', '"="', '"!="']
const AFTER_PROPERTY = [
  ...['"."', '<AND>', '"between"', '"contains"', '"="', '"in"', '"iterator"', '"like"'],
  ...['"maxresults"', '"!="', '<NOT>', '<OR>', '"order"', '"orderby"', '"startposition"'],
  ...[...EQUALITIES, '"."'],
]
const AFTER_ENTITY = [
  '","',
  '"iterator"',
  '"maxresults"',
  '"order"',
  '"orderby"',
  '"startposition"',
]

function expecting(found: string, list: string[], end = true): string {
  const rest = list.map((one) => `    ${one} ...\n`).join('')
  return `QueryParserError: Encountered ${found}.\nWas expecting one of:\n${end ? '    <EOF> \n' : ''}${rest}    `
}

// Queries the real service was sent, with the refusals it gave.
const REFUSED: [string, string, string][] = [
  [
    'SELECT * FROM Customers',
    '4001',
    'QueryValidationError: invalid context declaration: Customers',
  ],
  ['SELECT * FROM User', '4001', 'QueryValidationError: Metadata not found for Entity: User'],
  [
    "SELECT * FROM Customer WHERE Name = 'Test'",
    '4001',
    'QueryValidationError: Property Name not found for Entity Customer',
  ],
  [
    "SELECT * FROM Customer WHERE CustomerTypeRef = '1'",
    '4001',
    "QueryValidationError: property 'CustomerTypeRef' is not queryable",
  ],
  [
    'SELECT * FROM Customer MAXRESULTS 2000',
    '4001',
    'QueryValidationError: value 2000 is too large. Max allowed value is 1000',
  ],
  [
    'SELECT * FROM Customer MAXRESULTS 0',
    '4001',
    'QueryValidationError: value 0 is too small. Min allowed value is 1',
  ],
  [
    'SELECT * FROM Customer STARTPOSITION -1',
    '4000',
    'QueryParserError: Invalid content. Lexical error at line 1, column 40.  Encountered: <EOF> after : "-1"',
  ],
  ['SELECT * FROM Customer WHERE Id = null', '4001', 'QueryValidationError: value is not set'],
  [
    'SELECT * FROM Customer WHERE Id = true',
    '4002',
    "QueryProcessingError: class java.lang.Boolean cannot be cast to class java.lang.String (java.lang.Boolean and java.lang.String are in module java.base of loader 'bootstrap')",
  ],
  [
    "SELECT * FROM Customer WHERE Id = '161' OR Id = '162'",
    '4000',
    'QueryParserError: Encountered <OR> "OR" at line 1, column 41',
  ],
  [
    "SELECT * FROM Customer WHERE (Id = '1')",
    '4000',
    'QueryParserError: Encountered "(" "(" at line 1, column 30',
  ],
  [
    "SELECT * FROM Customer WHERE Id BETWEEN '1' AND '2'",
    '4000',
    'QueryParserError: Encountered "between" "BETWEEN" at line 1, column 33',
  ],
  [
    'SELECT * Customer',
    '4000',
    expecting('" <IDENTIFIER> "Customer "" at line 1, column 10', [
      '","',
      '"from"',
      ...AFTER_ENTITY.slice(1),
      '"where"',
    ]),
  ],
  [
    "SELECT * FROM Customer WHRE Id = '161'",
    '4000',
    expecting('" <IDENTIFIER> "Id "" at line 1, column 29', [...AFTER_ENTITY, '"where"']),
  ],
  [
    'SELECT * FROM Customer WHERE Id =',
    '4000',
    expecting('"<EOF>" at line 1, column 33', ['"false"', '"true"'], false),
  ],
  [
    'SELECT * FROM Customer WHERE Active = 1',
    '4000',
    expecting('" <INTEGER> "1 "" at line 1, column 39', ['"false"', '"true"'], false),
  ],
  [
    'SELECT * FROM Customer WHERE Balance > 0',
    '4000',
    expecting('" ">" "> "" at line 1, column 38', AFTER_PROPERTY),
  ],
]

async function queries(): Promise<void> {
  await reset()
  for (const [sql, code, detail] of REFUSED)
    eq(`refused: ${sql}`, fault(await ask(sql)), [code, null, detail])
  eq('an empty query', fault(await api('POST', '/query', '')), [
    '4000',
    'Query',
    'QueryParserError: null',
  ])
  eq(
    'a query as a POST body',
    (await api('POST', '/query', 'select count(*) from Bill')).body.QueryResponse,
    {
      totalCount: 2,
    },
  )
  eq('an entity the sim does not hold', codeOf(await ask('select * from Estimate')), '500')

  const names = (sql: string): Promise<JsonValue> => listed(sql, 'DisplayName')
  eq(
    'names sort by their own name whatever its case, and the inactive stay out',
    await names('select * from Customer'),
    ['Birch Cafe', 'East Field', 'Maple School', 'MN Rentals', "O'Dell Orchard"],
  )
  eq(
    'the inactive when asked for',
    await names(
      'SELECT * FROM customer WHERE Active IN (true, false) MAXRESULTS 1 STARTPOSITION 6',
    ),
    ['Willow Inn (deleted)'],
  )
  eq(
    'text matches whatever its case',
    await names("select * from Customer where DisplayName like '%m%s%'"),
    ['Maple School', 'MN Rentals'],
  )
  eq(
    '_ is any one letter in a pattern',
    await names("select * from Customer where DisplayName like 'M_ Rentals'"),
    ['MN Rentals'],
  )
  eq(
    'a quote is escaped by a backslash',
    await names("select * from Customer where DisplayName = 'O\\'Dell Orchard'"),
    ["O'Dell Orchard"],
  )
  eq(
    'and not by another quote',
    codeOf(await ask("select * from Customer where DisplayName = 'O''Dell Orchard'")),
    '4000',
  )
  eq('a NOT is ignored', await listed('select * from Customer where not Active = false'), ['6'])
  eq(
    'ids compare as numbers',
    await listed("select * from Item where Id > '1' and Id < '12' orderby Id desc"),
    ['3', '2'],
  )

  eq('transactions come newest first', await listed('select * from Invoice', 'DocNumber'), [
    '1005',
    '1004',
    '1003',
    '1002',
    '1001',
  ])
  eq(
    'conditions on a balance, a customer and a date',
    await listed(
      "select * from Invoice where Balance > '0' and CustomerRef in ('1','3','4') and TxnDate >= '2026-04-01' order by TxnDate",
    ),
    ['104', '105'],
  )
  eq(
    'a time in another zone',
    await listed("select * from Bill where MetaData.LastUpdatedTime > '2026-06-08T17:59:59Z'"),
    ['109'],
  )
  eq(
    'a page',
    (await ask('select Id from Invoice orderby Id startposition 2 maxresults 2')).body
      .QueryResponse,
    {
      Invoice: [
        { sparse: true, Id: '103', LinkedTxn: [], Line: [] },
        { sparse: true, Id: '104', LinkedTxn: [], Line: [] },
      ],
      startPosition: 2,
      maxResults: 2,
      totalCount: 2,
    },
  )
  eq('nothing found', (await ask("select * from Vendor where Id = '1'")).body.QueryResponse, {})
  for (const [sql, ids] of [
    [
      "select * from cUstomer where givenname = 'dana' and metadata.CREATETIME > '2020-01-01'",
      ['1'],
    ],
    ["select * from Invoice where TxnDate <= '2026-04-20'", ['104', '103', '101']],
    // QuickBooks takes these on names and accounts and then ignores them.
    ["select * from Customer where Id > '3'", ['1', '3', '2', '5', '4']],
    ["select * from Customer where Id > '3' orderby Id", ['4', '5']],
    ["select * from Vendor where DisplayName >= 'S' orderby DisplayName", ['7', '9', '8']],
    ["select * from Customer where DisplayName >= 'M' orderby Id", ['2', '4', '5']],
    ["select * from Account where AccountType = 'Bank' and Id > '1' orderby Id", ['1', '2']],
    ["select * from Account where AccountType = 'Bank' and Name != 'Savings'", ['1', '2']],
    ["select * from Account where AccountType = 'Bank' and CurrentBalance > '9999'", ['1', '2']],
    ["select * from Account where AccountType in ('Bank', 'Credit Card')", ['1', '2', '7']],
    ["select * from Account where Classification = 'equity'", []],
    ["select * from Account where Name like '%sav%'", ['2']],
    ["select * from Account where AccountType = 'Bank' and Description = ''", []],
    ["select * from Account where AccountType = 'Bank' and CurrentBalance in ('0')", ['1', '2']],
    [
      "select * from Account where AccountType = 'Bank' and MetaData.CreateTime = '1999-01-01'",
      ['1', '2'],
    ],
    ["select * from Term where Name > 'Net 15' and Id >= '2'", ['2', '3']],
    // A customer's balance is asked of it and those under it.
    ["select * from Customer where Balance = '120'", ['3', '2']],
    ["select * from Customer where BalanceWithJobs > '9999' and Id = '1'", ['1']],
    ['select * from Customer where Job = true', ['3']],
    ["select * from Customer where Balance in ('120')", ['1', '3', '2', '5', '4']],
    ["select * from Account where AcctNum = '1'", []],
    ["select * from Customer where CompanyName != 'Birch Cafe'", ['2']],
    ["select * from Purchase where DocNumber != '202'", ['113']],
    ["select * from Purchase where DocNumber < '5'", ['113', '112']],
    ['select * from Purchase orderby DocNumber', ['112', '113']],
    ['select * from Customer orderby CompanyName desc', ['3', '4', '5', '2', '1']],
    ["select * from Invoice where CustomerRef > '3'", ['106', '105']],
    ["select * from Item where Type = 'service'", ['1', '2']],
    ["select * from Item where Type in ('Service', 'NonInventory')", ['1', '2', '3']],
    ['select * from Invoice where DueDate < CURRENT_DATE', ['105', '104', '103', '101']],
    ["select * from Customer where DisplayName like '.%'", []],
    ["select * from Customer where PrimaryEmailAddr = 'dana@example.com'", ['1']],
    ["select * from Bill where MetaData.LastUpdatedTime > '2026-06-08T15:00:00'", []],
    ["select * from Payment where CustomerRef = '4'", ['108']],
    ["select * from Payment where TxnDate >= '2026-06-05' and TxnDate <= '2026-06-11'", ['107']],
    ["select * from Payment where CustomerRef = '4' and TxnDate >= '2026-06-13'", []],
    ["select * from Invoice where CustomerRef = '1'", ['103', '101']],
    ["select * from Invoice where DocNumber = '1003'", ['104']],
    ["select * from Invoice where DocNumber like '%03'", ['104']],
    ["select * from Bill where VendorRef = '7'", ['109']],
    ["select * from Bill where DocNumber = 'ap-77'", ['109']],
    ["select * from Bill where TxnDate >= '2026-06-01'", ['110']],
    ['select * from Bill orderby TxnDate desc', ['110', '109']],
    ["select * from Customer where FamilyName = 'birch'", ['1']],
    ["select * from Vendor where DisplayName like '%yard%'", ['8']],
    // With no % a pattern is the whole text, but on an account a part of it.
    ["select * from Vendor where DisplayName like 'stone yard'", ['8']],
    ["select * from Vendor where DisplayName like 'stone'", []],
    ["select * from Vendor where DisplayName like 'Stone Yard_'", []],
    ["select * from Account where Name like 'hecki'", ['1']],
    ["select * from Account where Name like 'c_eck'", ['1']],
    ["select * from Account where Name like 'c%g' and AccountType = 'Bank'", ['1']],
    ["select * from Account where AcctNum like '%1%'", []],
    ["select * from Invoice where DocNumber = ''", []],
    ["select * from Purchase where DocNumber in ('')", []],
  ] as [string, string[]][])
    eq(sql, await listed(sql), ids)
  for (const [sql, code, detail] of [
    [
      "select * from Item where Type = 'Tool'",
      '2010',
      'Property Name:Tool specified is unsupported or invalid',
    ],
    ["select * from Item where Type != 'Service'", '2090', 'Invalid Number : Service'],
    ["select * from Term where Id != '1'", '2010', 'Request has invalid or unsupported property'],
    [
      "select * from Invoice where MetaData.CreateTime like '%2026%'",
      '4001',
      "QueryValidationError: value %2026% is not valid for property 'MetaData.CreateTime'",
    ],
    [
      "select * from Account where Active like '%t%'",
      '4001',
      "value %t% is not valid for property 'Active'",
    ],
    [
      'select * from Invoice orderby CustomerRef',
      '4001',
      "QueryValidationError: property 'CustomerRef' is not sortable",
    ],
    ['select * from Account orderby AccountType', '4001', "property 'AccountType' is not sortable"],
    [
      "select * from Payment where PrivateNote like '%a%'",
      '4001',
      "QueryValidationError: property 'PrivateNote' is not queryable",
    ],
    [
      "select * from Vendor where Notes = 'x'",
      '4001',
      "QueryValidationError: property 'Notes' is not queryable",
    ],
    [
      "select * from Customer where FamilyName in 'Birch,Hill'",
      '4000',
      'QueryParserError: Encountered " <STRING> "\\\'Birch,Hill\\\' "" at line 1, column 44.\nWas expecting:\n    "(" ...\n    ',
    ],
    [
      'select * from Invoice where TxnDate like current_date',
      '4000',
      'QueryParserError: Encountered " "current_date" "current_date "" at line 1, column 42.\nWas expecting:\n    <STRING> ...\n    ',
    ],
    [
      "select * from Invoice where TxnDate like '2026-06-30'",
      '4000',
      'QueryParserError: Encountered " <DATETIME> "\\\'2026-06-30\\\' "" at line 1, column 42.\nWas expecting:\n    <STRING> ...\n    ',
    ],
    [
      "select * from Purchase where PaymentType = 'cash'",
      '4002',
      'QueryProcessingError: Purchase type cash is invalid.',
    ],
    [
      'select * from Account where SubAccount != true',
      '2010',
      'Request has invalid or unsupported property',
    ],
    [
      "select * from Invoice where MetaData.CreateTime > '+275760-09-13T00:00:00'",
      '4001',
      "QueryValidationError: value +275760-09-13T00:00:00 is not valid for property 'MetaData.CreateTime'",
    ],
    [
      'select BillAddr from Customer',
      '4001',
      'QueryValidationError: Property BillAddr not found for Entity Customer',
    ],
  ] as [string, string, string][])
    eq(`refused: ${sql}`, fault(await ask(sql)), [code, null, detail])
  eq(
    'an account type is spelled as it is',
    [
      fault(await ask("select * from Account where AccountType = 'bank'")),
      fault(await ask("select * from Account where AccountType in ('Bank', 'Tool')")),
    ],
    ['equals', 'matchesAny'].map((one) => [
      '2010',
      `AccountType.${one}`,
      `invalid value for field : AccountType.${one}`,
    ]),
  )
  const inOrder = (one: Obj): Obj =>
    Object.fromEntries(Object.entries(one).sort(([a], [b]) => (a < b ? -1 : 1)))
  for (const [sql, want] of [
    [
      "select Balance, MetaData.CreateTime from Customer where Id = '1'",
      {
        Balance: 250,
        sparse: true,
        Id: '1',
        MetaData: { CreateTime: '2025-01-01T09:00:00-08:00' },
      },
    ],
    [
      "select TotalAmt, Line from Bill where Id = '110'",
      {
        TotalAmt: 145,
        sparse: true,
        Id: '110',
        SyncToken: '0',
        Line: [{ Id: '1', LinkedTxn: [], DetailType: 'ItemBasedExpenseLineDetail' }],
      },
    ],
    [
      "select TotalAmt, sparse from Payment where Id = '107'",
      { TotalAmt: 80, sparse: true, Id: '107', SyncToken: '0', Line: [] },
    ],
    [
      "select TotalAmt from BillPayment where Id = '111'",
      {
        TotalAmt: 100,
        sparse: true,
        Id: '111',
        SyncToken: '0',
        Line: [paying('109', 100, 'Bill')],
      },
    ],
    ["select Job, Level from Customer where Id = '3'", { Level: 1, sparse: true, Id: '3' }],
    [
      "select TxnDate from JournalEntry where Id = '100'",
      {
        TxnDate: '2025-01-01',
        sparse: true,
        Id: '100',
        Adjustment: false,
        Line: (await get('journalentry', '100')).Line ?? null,
      },
    ],
    [
      "select CurrentBalance from Account where Id = '8'",
      { CurrentBalance: 9000, sparse: true, Id: '8' },
    ],
  ] as [string, Obj][])
    eq(`only what was asked for: ${sql}`, inOrder(await firstOf(sql)), inOrder(want))
  eq(
    'an account in full is what it holds, debits less credits',
    (await get('account', '8')).CurrentBalance,
    -9000,
  )
  for (const [kind, total] of [
    ['Bill', 2],
    ['BillPayment', 1],
    ['JournalEntry', 1],
    ['Payment', null],
    ['Purchase', null],
    ['Vendor', null],
  ] as [string, JsonValue][])
    eq(
      `whether a list of ${kind} counts itself`,
      obj((await ask(`select * from ${kind}`)).body.QueryResponse).totalCount ?? null,
      total,
    )
  const chosen = obj(
    (await ask("select displayname from Customer where id = '1'")).body.QueryResponse,
  )
  eq('a chosen property in any case', obj(arr(chosen.Customer)[0]).DisplayName, 'Birch Cafe')
  eq('a property that is not there', codeOf(await ask('select Nope from Customer')), '4001')
  eq(
    'a value that is no number',
    codeOf(await ask("select * from Invoice where Balance = 'abc'")),
    '4001',
  )
  eq(
    'which is named as it was sent',
    JSON.stringify(fault(await ask("select * from Invoice where BALANCE = 'abc'"))).includes(
      "'BALANCE'",
    ),
    true,
  )
  eq('a page of no whole size', codeOf(await ask('select * from Invoice maxresults 1.5')), '4000')
  await Promise.all(
    Array.from({ length: 101 }, (_, i) => post('vendor', { DisplayName: `Vendor ${String(i)}` })),
  )
  const { Vendor, ...page } = obj((await ask('select * from Vendor')).body.QueryResponse)
  eq(
    'a page is 100 unless it says',
    [arr(Vendor).length, page],
    [100, { startPosition: 1, maxResults: 100 }],
  )
}

async function lists(): Promise<void> {
  await reset()
  const made = await post('customer', { GivenName: 'Ada', FamilyName: 'Reed', Notes: null })
  eq(
    'a customer is named by its parts, with its defaults',
    [
      made.Id ?? null,
      made.SyncToken ?? null,
      made.DisplayName ?? null,
      made.PrintOnCheckName ?? null,
      made.Taxable ?? null,
      made.Job ?? null,
      made.PreferredDeliveryMethod ?? null,
      made.Balance ?? null,
      made.Notes ?? null,
    ],
    ['10', '0', 'Ada Reed', 'Ada Reed', true, false, 'Print', 0, null],
  )
  eq(
    'a vendor takes the next id of the same count',
    (await post('vendor', { DisplayName: 'Pot Works' })).Id,
    '11',
  )
  eq(
    'a name with none of its parts',
    codeOf(await api('POST', '/customer', { Notes: 'x' })),
    '6080',
  )
  eq('a name in use', fault(await api('POST', '/vendor', { DisplayName: 'birch cafe' })), [
    '6240',
    '',
    'Validation failed',
  ])
  eq(
    'a name too long',
    codeOf(await api('POST', '/customer', { GivenName: 'x'.repeat(101) })),
    '2050',
  )
  eq('a name with a colon', codeOf(await api('POST', '/customer', { DisplayName: 'a:b' })), '2040')

  const { Id: lent = null } = await post('customer', { DisplayName: 'Quick Rentals' })
  const gone = await post('customer', { Id: lent, SyncToken: '0', sparse: true, Active: false })
  eq('an inactive name is marked', gone.DisplayName, 'Quick Rentals (deleted)')
  eq(
    'and is free to use',
    (await post('customer', { DisplayName: 'Quick Rentals' })).DisplayName,
    'Quick Rentals',
  )
  const back = await post('customer', { Id: lent, SyncToken: '1', sparse: true, Active: true })
  eq(
    'so it comes back with a number after it',
    [back.DisplayName ?? null, back.SyncToken ?? null],
    ['Quick Rentals-1', '2'],
  )
  const renamed = await post('customer', {
    Id: lent,
    SyncToken: '2',
    sparse: true,
    DisplayName: 'Quick Old',
  })
  eq(
    'and can be named anew',
    [renamed.DisplayName ?? null, renamed.SyncToken ?? null],
    ['Quick Old', '3'],
  )

  const sub = await post('customer', {
    DisplayName: 'West Field',
    ParentRef: ref('2'),
    Job: true,
  })
  eq(
    'a customer under another is a job',
    [sub.Job ?? null, sub.FullyQualifiedName ?? null, sub.Level ?? null],
    [true, 'Maple School:West Field', 1],
  )
  eq(
    'a customer cannot sit under its own',
    codeOf(
      await api('POST', '/customer', {
        Id: '2',
        SyncToken: '0',
        sparse: true,
        ParentRef: ref('3'),
        Job: true,
      }),
    ),
    '900',
  )
  eq(
    'which references say the name of what they are to',
    [
      (await get('customer', '3')).ParentRef ?? null,
      (await get('payment', '107')).DepositToAccountRef ?? null,
    ],
    [ref('2'), ref('4')],
  )
  eq(
    'a journal entry states no total, and an unpaid bill no payments',
    [
      (await get('journalentry', '100')).TotalAmt ?? null,
      (await get('bill', '110')).LinkedTxn ?? null,
    ],
    [0, []],
  )
  await post('customer', { Id: '2', SyncToken: '0', sparse: true, DisplayName: 'Oak School' })
  eq(
    'a rename shows wherever the name does',
    [
      (await get('customer', '3')).FullyQualifiedName ?? null,
      obj((await get('invoice', '104')).CustomerRef).name ?? null,
    ],
    ['Oak School:East Field', 'East Field'],
  )

  eq(
    'an old version',
    codeOf(await api('POST', '/customer', { Id: '2', SyncToken: '0', sparse: true, Notes: 'x' })),
    '5010',
  )
  eq(
    'no version',
    arr(fault(await api('POST', '/customer', { Id: '2', sparse: true }))).slice(0, 2),
    ['5010', ''],
  )
  eq(
    'an update of nothing there',
    codeOf(await api('POST', '/customer', { Id: '999', SyncToken: '0' })),
    '610',
  )
  const same = await post('customer', {
    Id: '2',
    SyncToken: '1',
    sparse: true,
    DisplayName: 'Oak School',
  })
  eq('a save that changes nothing leaves the version', same.SyncToken, '1')
  const full = await post('customer', { Id: '1', SyncToken: '0', DisplayName: 'Birch Cafe' })
  eq(
    'a full update clears what it leaves out',
    [full.GivenName ?? null, full.BillAddr ?? null, full.SyncToken ?? null],
    [null, null, '1'],
  )

  const item = await post('item', {
    Name: 'Mulch',
    Type: 'Service',
    IncomeAccountRef: ref('11'),
    UnitPrice: 1.123456789,
  })
  eq(
    'an item keeps seven decimals of its price',
    [item.UnitPrice ?? null, item.PurchaseCost ?? null, item.Active ?? null],
    [1.1234568, 0, true],
  )
  eq('an item needs a type', arr(fault(await api('POST', '/item', { Name: 'Bark' }))).slice(0, 2), [
    '9032',
    'Type',
  ])
  eq(
    'stock is not served',
    codeOf(
      await api('POST', '/item', { Name: 'Bark', Type: 'Inventory', IncomeAccountRef: ref('11') }),
    ),
    '500',
  )
  const account = await post('account', {
    Name: 'Water',
    AccountType: 'Expense',
    ParentRef: ref('15'),
  })
  eq(
    'an account under another',
    [
      account.FullyQualifiedName ?? null,
      account.Classification ?? null,
      account.CurrentBalance ?? null,
    ],
    ['Utilities:Water', 'Expense', 0],
  )
  eq(
    'a name in use under another is free at the top',
    (await post('account', { Name: 'Gas and Electric', AccountType: 'Expense' }))
      .FullyQualifiedName,
    'Gas and Electric',
  )
  eq(
    'an account type that is none',
    codeOf(await api('POST', '/account', { Name: 'X', AccountType: 'Cash' })),
    '2170',
  )
  eq(
    'a name cannot be deleted',
    codeOf(await api('POST', '/customer?operation=delete', { Id: '1', SyncToken: '1' })),
    '500',
  )
}

async function sales(): Promise<void> {
  await reset()
  const made = await post('invoice', {
    CustomerRef: ref('4'),
    Line: [sale('1', 2, 75), sale('3', 3, 12.5)],
  })
  eq(
    'an invoice fills in its number, dates and totals',
    [
      made.Id ?? null,
      made.DocNumber ?? null,
      made.TxnDate ?? null,
      made.DueDate ?? null,
      made.TotalAmt ?? null,
      made.Balance ?? null,
      made.EmailStatus ?? null,
    ],
    ['114', '1006', '2026-06-30', '2026-07-15', 187.5, 187.5, 'NotSet'],
  )
  const [first, , last] = arr(made.Line).map(obj)
  eq(
    'its lines are numbered, priced to an account and summed',
    [
      first?.Id ?? null,
      first?.LineNum ?? null,
      obj(obj(first?.SalesItemLineDetail).ItemAccountRef).name ?? null,
      last?.DetailType ?? null,
      last?.Amount ?? null,
    ],
    ['1', 1, 'Services', 'SubTotalLineDetail', 187.5],
  )
  eq(
    'the default term applies where the customer has none',
    (
      await post('invoice', {
        CustomerRef: ref('5'),
        TxnDate: '2026-01-31',
        Line: [sale('1', 1, 75)],
      })
    ).DueDate,
    '2026-03-02',
  )
  eq(
    "a customer's address is copied",
    obj((await post('invoice', { CustomerRef: ref('1'), Line: [sale('1', 1, 75)] })).BillAddr)
      .Line1,
    '9 Birch Road',
  )
  await agrees('three invoices')

  const bad = async (body: Obj, query = ''): Promise<JsonValue> => {
    const answer = fault(await api('POST', `/invoice${query}`, body))
    return Array.isArray(answer) ? answer.slice(0, 2) : answer
  }
  const Line = [sale('1', 1, 75)]
  const CustomerRef = ref('1')
  eq('no customer', await bad({ Line }), ['6560', 'Invoice'])
  eq('no line', await bad({ CustomerRef }), ['2020', 'Line'])
  eq(
    'a customer that is not there',
    codeOf(await api('POST', '/invoice', { CustomerRef: ref('99'), Line })),
    '2500',
  )
  eq(
    'an inactive customer',
    codeOf(await api('POST', '/invoice', { CustomerRef: ref('6'), Line })),
    '6250',
  )
  eq(
    'a line that does not multiply',
    await bad({ CustomerRef, Line: [{ ...sale('1', 2, 75), Amount: 100 }] }),
    ['6070', 'Line.Amount'],
  )
  eq('sales tax', await bad({ CustomerRef, Line, TxnTaxDetail: { TotalTax: 5 } }), ['500', null])
  eq(
    'another currency is the one the books are in',
    obj((await post('invoice', { CustomerRef, Line, CurrencyRef: ref('EUR') })).CurrencyRef).value,
    'USD',
  )
  eq('a date that is none', await bad({ CustomerRef, Line, TxnDate: '2026-02-30' }), ['2010', null])
  eq(
    'a number in use is taken where the company has not asked to be warned',
    (await post('invoice', { CustomerRef, Line, DocNumber: '1002' })).DocNumber,
    '1002',
  )
  eq('a refusal wrote nothing', (await ask('select count(*) from Invoice')).body.QueryResponse, {
    totalCount: 10,
  })

  const kept = arr((await get('invoice', '103')).Line)[1] ?? null
  const edited = await post('invoice', {
    Id: '103',
    SyncToken: '0',
    sparse: true,
    Line: [kept, sale('2', 1, 40)],
  })
  eq(
    'a line sent with its id keeps it, and a new one takes the next',
    arr(edited.Line).map((line) => obj(line).Id ?? null),
    ['2', '3', null],
  )
  const full = await post('invoice', {
    Id: '103',
    SyncToken: '1',
    CustomerRef,
    Line: [sale('2', 2, 40)],
  })
  eq(
    'a full update keeps the number and dates it today',
    [full.DocNumber ?? null, full.TxnDate ?? null, full.Balance ?? null],
    ['1002', '2026-06-30', 80],
  )
  await agrees('edits')
  const again = await post('invoice', full)
  eq('an answer sent back changes nothing', again.SyncToken, full.SyncToken)

  const bill = await post('bill', {
    VendorRef: ref('8'),
    Line: [expense('14', 60), expense('16', 5.55)],
  })
  eq(
    'a bill',
    [
      bill.DueDate ?? null,
      bill.TotalAmt ?? null,
      obj(bill.APAccountRef).value ?? null,
      (await get('vendor', '8')).Balance ?? null,
    ],
    ['2026-07-30', 65.55, '6', 210.55],
  )
  eq(
    'a bill without terms is due that day',
    (await post('bill', { VendorRef: ref('7'), Line: [expense('14', 1)] })).DueDate,
    '2026-06-30',
  )
  eq(
    "and a bill's",
    (
      await post('bill', {
        VendorRef: ref('7'),
        DocNumber: 'AP-77',
        Line: [expense('14', 1)],
      })
    ).DocNumber,
    'AP-77',
  )
  await agrees('two bills')
}

// Every record the sim holds, as it answers them.
async function everything(): Promise<string> {
  const kinds = [
    'Customer',
    'Vendor',
    'Item',
    'Account',
    'Invoice',
    'Payment',
    'Bill',
    'BillPayment',
  ]
  const answers = await Promise.all(
    kinds.map((kind) => ask(`select * from ${kind} maxresults 1000`)),
  )
  return JSON.stringify(answers.map(({ body }) => body.QueryResponse ?? null))
}

const card = (id: string): Obj => ({
  PayType: 'CreditCard',
  CreditCardPayment: { CCAccountRef: ref(id) },
})
const check = (id: string): Obj => ({ PayType: 'Check', CheckPayment: { BankAccountRef: ref(id) } })

// Writes that are refused, by the code each is refused with.
const ONE = { CustomerRef: ref('1'), Line: [sale('1', 1, 75)] }
const PAY = { CustomerRef: ref('1'), TotalAmt: 10 }
const OWED = { VendorRef: ref('8'), TotalAmt: 5, Line: [paying('110', 5, 'Bill')] }
const BILL = { VendorRef: ref('8'), Line: [expense('14', 5)] }
const REFUSED_WRITES: [string, string, Obj, string][] = [
  ['a total below zero', 'invoice', { ...ONE, Line: [sale('1', -1, 75)] }, '6000'],
  ['an exchange rate', 'invoice', { ...ONE, ExchangeRate: 2 }, '500'],
  ['a deposit', 'invoice', { ...ONE, Deposit: 5 }, '500'],
  ['a tax line', 'invoice', { ...ONE, TxnTaxDetail: { TaxLine: [{ Amount: 1 }] } }, '500'],
  [
    'a line that is taxed',
    'invoice',
    {
      ...ONE,
      Line: [
        {
          Amount: 5,
          DetailType: 'SalesItemLineDetail',
          SalesItemLineDetail: { ItemRef: ref('1'), TaxCodeRef: ref('TAX') },
        },
      ],
    },
    '500',
  ],
  ['an expense on an invoice', 'invoice', { ...ONE, Line: [expense('14', 5)] }, '500'],
  ['a line of no type', 'invoice', { ...ONE, Line: [{ Amount: 5 }] }, '2020'],
  ['lines that are no list', 'invoice', { ...ONE, Line: 'x' }, '2010'],
  ['a line that is no object', 'invoice', { ...ONE, Line: [5, sale('1', 1, 75)] }, '2010'],
  [
    'a detail that is no object',
    'invoice',
    { ...ONE, Line: [{ ...sale('1', 1, 75), SalesItemLineDetail: 5 }] },
    '2010',
  ],
  ['an id that is no text', 'invoice', { ...ONE, CustomerRef: { value: {} } }, '2010'],
  ['a number that is an object', 'invoice', { ...ONE, DocNumber: { a: 1 } }, '2010'],
  [
    'an amount past counting',
    'invoice',
    { ...ONE, Line: [{ ...sale('1', 1, 75), Amount: 5e13 }] },
    '2240',
  ],
  [
    'a price that is a word',
    'item',
    { Name: 'Bark', UnitPrice: 'abc', IncomeAccountRef: ref('11') },
    '2010',
  ],
  ['a group of items', 'item', { Name: 'Bark', Type: 'Group', IncomeAccountRef: ref('11') }, '500'],
  ['a flag that is a word', 'customer', { DisplayName: 'Bark', Active: 'maybe' }, '2010'],
  [
    'an income account under an expense',
    'account',
    { Name: 'X', AccountType: 'Income', ParentRef: ref('15') },
    '6000',
  ],
  ['a type only JavaScript knows', 'account', { Name: 'X', AccountType: 'constructor' }, '2170'],
  [
    'receivables made inactive',
    'account',
    { Id: '3', SyncToken: '0', sparse: true, Active: false },
    '500',
  ],
  [
    'another detail type for undeposited funds',
    'account',
    { Id: '4', SyncToken: '0', sparse: true, AccountSubType: 'OtherCurrentAssets' },
    '500',
  ],
  ['a bill line on payables', 'bill', { ...BILL, Line: [expense('6', 5)] }, '6000'],
  [
    'an item with nowhere to go, found after the bill is stored',
    'bill',
    {
      ...BILL,
      Line: [
        {
          Amount: 5,
          DetailType: 'ItemBasedExpenseLineDetail',
          ItemBasedExpenseLineDetail: { ItemRef: ref('1') },
        },
      ],
    },
    '6000',
  ],
  [
    'a payment on a credit memo',
    'payment',
    { ...PAY, Line: [paying('103', 5, 'CreditMemo')] },
    '500',
  ],
  [
    'a payment on an invoice that is not there',
    'payment',
    { ...PAY, Line: [paying('999', 5)] },
    '610',
  ],
  [
    'a payment of its lines wiped by a word',
    'payment',
    { Id: '102', SyncToken: '0', sparse: true, Line: 'x' },
    '2010',
  ],
  [
    'a bill paid out of rent',
    'billpayment',
    { ...OWED, ...check('1'), APAccountRef: ref('14') },
    '6430',
  ],
  ['a bill payment from no account', 'billpayment', { ...OWED, PayType: 'Check' }, '2020'],
]

async function refusals(): Promise<void> {
  await reset()
  const before = await everything()
  for (const [what, path, body, code] of REFUSED_WRITES)
    eq(`refused: ${what}`, codeOf(await api('POST', `/${path}`, body)), code)
  eq('and none of them wrote a thing', (await everything()) === before, true)
}

const UNREADABLE =
  'Property Name:failed to parse json object; a property specified is unsupported or invalid'
const GONE =
  "Object Not Found : Something you're trying to use has been made inactive. Check the fields with accounts, customers, items, vendors or employees."
const PARENTED = 'ParentRef is either required or not if Job is true or false.'
const WRONG_ACCOUNT =
  'Invalid account type: Check your account details before you continue. You may need to select a different type of account for your transaction.'
const ACCOUNT_TYPED =
  'Either an Account.AccountType or an Account.AccountSubType must be specified.'
const LENGTH = 'String length specified does not match the supported length.'
const RANGE = 'The number is not within supported range.'
const LINKLESS = 'Required parameter LinkedTxn is missing in the request'
const SERVICE = { Name: 'Bark', Type: 'Service', IncomeAccountRef: ref('11') }
const EDIT = { SyncToken: '0', sparse: true }

// Refusals in the words a sandbox company gave them.
const SAID: [string, string, Obj, [string, string | null, string]][] = [
  [
    'a customer of no name',
    'customer',
    { CompanyName: 'Bark' },
    [
      '6080',
      'Title, GivenName, MiddleName, FamilyName, Suffix, DisplayName',
      'Title, GivenName, MiddleName, FamilyName, DisplayName, Suffix - one of these must be non-empty.',
    ],
  ],
  [
    'a vendor of no name',
    'vendor',
    { CompanyName: 'Bark' },
    [
      '2010',
      'DisplayName',
      "Field 'displayName' has coerced Null value for NonNull type 'String!' : DisplayName",
    ],
  ],
  [
    'a colon in a customer',
    'customer',
    { DisplayName: 'a:b' },
    ['2040', 'DisplayName', 'Element contains invalid characters. a:b'],
  ],
  [
    'a tab in a vendor',
    'vendor',
    { DisplayName: 'a\tb' },
    [
      '2010',
      'DisplayName',
      "Field 'DisplayName' must not contain ':' TAB or newline characters : DisplayName",
    ],
  ],
  [
    'a tab in an item',
    'item',
    { ...SERVICE, Name: 'a\tb' },
    [
      '6000',
      '',
      "Business Validation Error: Not a valid product or service name.  Names must have at least one character and cannot include tabs, newlines or ':'.",
    ],
  ],
  [
    'a colon in an account',
    'account',
    { Name: 'a:b', AccountType: 'Expense' },
    [
      '2180',
      'Name',
      'Names must have at least one character, must be on one line, and cannot include colons or tabbing.',
    ],
  ],
  [
    'a long name of a customer',
    'customer',
    { DisplayName: 'x'.repeat(501) },
    ['2050', 'DisplayName', `${LENGTH} Min:0 Max:500 supported. Supplied length:501`],
  ],
  [
    'long notes',
    'customer',
    { DisplayName: 'Bark', Notes: 'x'.repeat(4001) },
    ['2050', 'Notes', `${LENGTH} Min:0 Max:4,000 supported. Supplied length:4,001`],
  ],
  [
    'a long name of a vendor',
    'vendor',
    { DisplayName: 'x'.repeat(501) },
    [
      '2010',
      'DisplayName',
      "Field 'DisplayName' exceeds the maximum length of 500 characters : DisplayName",
    ],
  ],
  [
    'a long name of an account',
    'account',
    { Name: 'x'.repeat(101), AccountType: 'Expense' },
    ['2050', 'Name', `${LENGTH} Min:1 Max:100 supported. Supplied length:{2}`],
  ],
  [
    'an address that is no email',
    'customer',
    { DisplayName: 'Bark', PrimaryEmailAddr: { Address: 'nope' } },
    [
      '2210',
      'PrimaryEmailAddr',
      'Email Address does not conform to the syntax rules of RFC 822. Supplied value:nope',
    ],
  ],
  [
    "a vendor's",
    'vendor',
    { DisplayName: 'Bark', PrimaryEmailAddr: { Address: 'nope' } },
    ['2210', '', 'Email Address does not conform to the syntax rules of RFC 822'],
  ],
  [
    'a bill sent to none',
    'invoice',
    { ...ONE, BillEmail: { Address: 'nope' } },
    [
      '2210',
      'BillEmail',
      'Email Address does not conform to the syntax rules of RFC 822. Supplied value:nope',
    ],
  ],
  ['a field that is none', 'customer', { DisplayName: 'Bark', Hue: 1 }, ['2010', null, UNREADABLE]],
  [
    'a field that is none in a line',
    'invoice',
    { ...ONE, Line: [{ ...sale('1', 1, 75), Hue: 1 }] },
    ['2010', null, UNREADABLE],
  ],
  [
    'a line of a type that is none',
    'invoice',
    { ...ONE, Line: [{ Amount: 5, DetailType: 'Nope' }] },
    ['2010', null, UNREADABLE],
  ],
  [
    'an opening balance',
    'customer',
    { DisplayName: 'Bark', Balance: 55 },
    ['500', null, 'Operation an opening balance is not supported.'],
  ],
  [
    'a sub-customer that is no job',
    'customer',
    { DisplayName: 'Bark', ParentRef: ref('2') },
    ['6150', 'Job', PARENTED],
  ],
  [
    'a job under nobody',
    'customer',
    { DisplayName: 'Bark', Job: true },
    ['6150', 'ParentRef', PARENTED],
  ],
  [
    'a customer under itself',
    'customer',
    { Id: '1', ...EDIT, ParentRef: ref('1'), Job: true },
    ['900', '', 'Parent Cannot Be Child : This item cant be a sub-item of itself.'],
  ],
  [
    'a customer under one that is not there',
    'customer',
    { DisplayName: 'Bark', ParentRef: ref('999'), Job: true },
    ['2500', 'Reference Id', 'Invalid Reference Id : Names element id 999 not found'],
  ],
  [
    'an account that is not there',
    'item',
    { ...SERVICE, IncomeAccountRef: ref('999') },
    ['2500', 'Reference Id', 'Invalid Reference Id : Accounts element id 999 not found'],
  ],
  [
    'a reference that is a word',
    'invoice',
    { ...ONE, CustomerRef: ref('abc') },
    ['2090', 'CustomerRef.value', 'Invalid Number : abc'],
  ],
  ['a term that is not there', 'invoice', { ...ONE, SalesTermRef: ref('999') }, ['610', '', GONE]],
  [
    'a version that is a word',
    'customer',
    { Id: '1', SyncToken: 'abc', sparse: true },
    ['2090', 'SyncToken', 'Invalid Number : abc'],
  ],
  [
    'no version of a vendor',
    'vendor',
    { Id: '7', sparse: true },
    ['2010', 'SyncToken', "Field 'version' has coerced Null value for NonNull type : SyncToken"],
  ],
  [
    'no version of an account',
    'account',
    { Id: '15', sparse: true },
    [
      '500',
      null,
      'Operation operation could not find resource for entity account is not supported.',
    ],
  ],
  [
    'a customer that is not there',
    'customer',
    { Id: '999', ...EDIT },
    ['610', 'Id', 'Object Not Found : 999'],
  ],
  [
    'a vendor that is not there',
    'vendor',
    { Id: '999', ...EDIT },
    ['2500', 'ParentRef, TermRef, PaymentMethodRef, CurrencyRef, etc.', 'Validation failed'],
  ],
  [
    'an account that is not there to change',
    'account',
    { Id: '999', ...EDIT },
    ['101', null, 'Ledger account not found'],
  ],
  [
    'an invoice that is not there',
    'invoice',
    { Id: '999', ...EDIT },
    ['610', '', 'Object Not Found : Another user has deleted this transaction.'],
  ],
  ['nor to delete', 'invoice?operation=delete', { Id: '999', SyncToken: '0' }, ['610', '', GONE]],
  [
    'a delete of no version',
    'invoice?operation=delete',
    { Id: '103' },
    ['2020', 'SyncToken', 'Required parameter SyncToken is missing in the request'],
  ],
  [
    'an operation that is none',
    'invoice?operation=frob',
    { Id: '103', SyncToken: '0' },
    ['500', 'Operation', 'Operation frob is not supported.'],
  ],
  [
    'a void of a bill payment by its operation',
    'billpayment?operation=void',
    { Id: '111', SyncToken: '0' },
    ['500', 'Operation', 'Operation void is not supported.'],
  ],
  [
    'a void of a payment by its operation',
    'payment?operation=void',
    { Id: '107', SyncToken: '0' },
    [
      '6000',
      '',
      "Business Validation Error: You can't void this credit card amount because this transaction doesn't have an outstanding credit card amount.",
    ],
  ],
  [
    'a customer who still owes made inactive',
    'customer',
    { Id: '1', ...EDIT, Active: false },
    [
      '6220',
      '',
      "The entity you are trying to delete has an open balance. : This customer can't be deleted because it has a non-zero balance.",
    ],
  ],
  [
    'a customer over others made inactive',
    'customer',
    { Id: '2', ...EDIT, Active: false },
    [
      '800',
      '',
      "Cannot Delete Object : You can't make this customer inactive because it has sub customers.",
    ],
  ],
  [
    'a vendor still owed made inactive',
    'vendor',
    { Id: '8', ...EDIT, Active: false },
    ['6220', '', 'The entity you are trying to delete has an open balance'],
  ],
  [
    'a change to an inactive customer',
    'customer',
    { Id: '6', ...EDIT, Notes: 'x' },
    [
      '6000',
      '',
      'Business Validation Error: You cannot modify a list element that has been deleted.',
    ],
  ],
  [
    'a change to an inactive account',
    'account',
    { Id: '18', ...EDIT, Description: 'x' },
    ['2010', null, 'Request has invalid or unsupported property'],
  ],
  [
    'an item of no account',
    'item',
    { Name: 'Bark', Type: 'Service' },
    [
      '2020',
      null,
      'Required parameter ExpenseAccountRef or IncomeAccountRef is missing in the request',
    ],
  ],
  [
    'an item of a type that is none',
    'item',
    { ...SERVICE, Type: 'service' },
    ['2010', null, UNREADABLE],
  ],
  [
    'an item under one that is no category',
    'item',
    { ...SERVICE, SubItem: true, ParentRef: ref('1') },
    ['700', '', 'Parent Reference Invalid : Select a category.'],
  ],
  [
    'an item sold into receivables',
    'item',
    { ...SERVICE, IncomeAccountRef: ref('3') },
    [
      '6430',
      '',
      "Invalid account type: You can't associate a product or service with accounts of certain types (such as Accounts Receivable and Accounts Payable). If the product or service is something you sell, use an income account. If the the product or service is something you buy, use an expense account.",
    ],
  ],
  [
    'an item sold into an inactive account',
    'item',
    { ...SERVICE, IncomeAccountRef: ref('18') },
    [
      '6000',
      '',
      'Business Validation Error: The account associated with this product or service has been deleted. Please undelete first or pick another one.',
    ],
  ],
  [
    'a price out of range',
    'item',
    { ...SERVICE, UnitPrice: 1e11 },
    [
      '2240',
      'UnitPrice',
      `${RANGE} Min:-99,999,999,999 Max:99,999,999,999 supported. Supplied value:100,000,000,000`,
    ],
  ],
  [
    "an item's name in use",
    'item',
    { ...SERVICE, Name: 'planting' },
    ['6240', null, 'The name supplied already exists. : Id=2'],
  ],
  [
    'an item renamed to a name in use',
    'item',
    { Id: '1', ...EDIT, Name: 'Planting' },
    [
      '6240',
      '',
      'The name supplied already exists. : Another product or service is already using this name.  Please use a different name.',
    ],
  ],
  [
    "an account's name in use",
    'account',
    { Name: 'visa', AccountType: 'Credit Card' },
    [
      '6240',
      'Name',
      'The name supplied already exists. : An account already has the same display name. Display Name must be unique. Please provide a different display name.',
    ],
  ],
  [
    'an account renamed to a name in use',
    'account',
    { Id: '2', ...EDIT, Name: 'Checking' },
    ['2010', null, 'Request has invalid or unsupported property'],
  ],
  ['an account of no type', 'account', { Name: 'X' }, ['2170', 'AccountSubType', ACCOUNT_TYPED]],
  [
    'an account of no name',
    'account',
    { AccountType: 'Expense' },
    ['2010', 'Name', 'value must not be null : Name'],
  ],
  [
    "a detail type that is another type's",
    'account',
    { Name: 'X', AccountType: 'Expense', AccountSubType: 'Checking' },
    [
      '2170',
      'AccountSubType',
      'Invalid Enumeration : Invalid Account.AccountType && Account.SubType',
    ],
  ],
  [
    'a second opening balance equity',
    'account',
    { Name: 'X', AccountType: 'Equity' },
    [
      '6000',
      'AccountSubType',
      'Business Validation Error: There can be only one account of this detail type.',
    ],
  ],
  [
    'an account under one of another type',
    'account',
    { Name: 'X', AccountType: 'Income', ParentRef: ref('15') },
    [
      '6000',
      'ParentRef.value',
      'Business Validation Error: For subaccounts, you must select the same account type as their parent.',
    ],
  ],
  [
    'an account under nothing',
    'account',
    { Name: 'X', AccountType: 'Income', ParentRef: ref('999') },
    ['2010', null, 'Request has invalid or unsupported property'],
  ],
  [
    'an invoice of nothing at all',
    'invoice',
    {},
    ['2020', 'Line', 'Required parameter Line is missing in the request'],
  ],
  [
    'an invoice to nobody',
    'invoice',
    { Line: [sale('1', 1, 75)] },
    ['6560', 'Invoice', 'CustomerRef is missing in the request'],
  ],
  [
    'an invoice to an inactive customer',
    'invoice',
    { ...ONE, CustomerRef: ref('6') },
    [
      '6250',
      '',
      'The customer you have specified has been deleted. You cannot create or edit a transaction with a deleted customer.',
    ],
  ],
  [
    'an invoice below zero',
    'invoice',
    { ...ONE, Line: [sale('1', -1, 75)] },
    ['6000', '', 'Business Validation Error: Enter a transaction amount that is 0 or greater.'],
  ],
  [
    'an invoice of more than an account holds',
    'invoice',
    { ...ONE, Line: [sale('1', 1, 99_999_999_999)] },
    [
      '6000',
      '',
      'Business Validation Error: An amount is either too large (> 99,999,999,999) or too small (< -99,999,999,999), or saving this transaction would result in an account balance that is too large (> 99,999,999,999) or too small (< -99,999,999,999).',
    ],
  ],
  ['a day no month has', 'invoice', { ...ONE, TxnDate: '2026-02-30' }, ['2010', null, UNREADABLE]],
  [
    'a bill changed without its vendor',
    'bill',
    { Id: '110', ...EDIT, PrivateNote: 'x' },
    ['2020', 'VendorRef', 'Required parameter VendorRef is missing in the request'],
  ],
  [
    'a bill line on no account',
    'bill',
    {
      ...BILL,
      Line: [{ Amount: 5, DetailType: 'AccountBasedExpenseLineDetail' }],
    },
    [
      '2020',
      'Line.AccountBasedExpenseLineDetail',
      'Required parameter Line.AccountBasedExpenseLineDetail is missing in the request',
    ],
  ],
  [
    'a bill line on receivables',
    'bill',
    { ...BILL, Line: [expense('3', 5)] },
    [
      '6000',
      '',
      "Business Validation Error: You can't use an Accounts Receivable account on a Bill.",
    ],
  ],
  [
    'a bill line on payables',
    'bill',
    { ...BILL, Line: [expense('6', 5)] },
    [
      '6000',
      '',
      "Business Validation Error: You can't use an Accounts Payable account on the detail portion of a Bill.",
    ],
  ],
  [
    'a sale on a bill',
    'bill',
    { ...BILL, Line: [sale('1', 1, 75)] },
    ['2020', 'Line.DetailType', 'Required parameter Line.DetailType is missing in the request'],
  ],
  [
    'a bill owed out of a bank account',
    'bill',
    { ...BILL, APAccountRef: ref('1') },
    ['6430', '', WRONG_ACCOUNT],
  ],
  [
    'a payment of nothing',
    'payment',
    { ...PAY, TotalAmt: 0.004 },
    ['6000', '', 'Business Validation Error: Enter a transaction amount to continue.'],
  ],
  [
    'a payment below zero',
    'payment',
    { ...PAY, TotalAmt: -5 },
    ['2240', 'TotalAmt', `${RANGE} Min:0 Max:999,999,999 supported. Supplied value:-5`],
  ],
  [
    'a payment into rent',
    'payment',
    { ...PAY, DepositToAccountRef: ref('14') },
    ['6430', '', WRONG_ACCOUNT],
  ],
  [
    'a payment into receivables',
    'payment',
    { ...PAY, DepositToAccountRef: ref('3') },
    [
      '6000',
      '',
      'Business Validation Error: The payments you entered add up to more than the amount received.',
    ],
  ],
  [
    'a payment line that links nothing',
    'payment',
    { ...PAY, Line: [{ Amount: 5 }] },
    ['2020', 'LinkedTxn', LINKLESS],
  ],
  [
    'a payment on a type that is none',
    'payment',
    { ...PAY, Line: [paying('103', 5, 'Nope')] },
    ['2170', 'LinkedTxn.TxnType', 'Invalid Enumeration : Nope'],
  ],
  [
    'a payment on an invoice that is not there',
    'payment',
    { ...PAY, Line: [paying('999', 5)] },
    ['610', '', GONE],
  ],
  [
    "a payment on another customer's invoice",
    'payment',
    { ...PAY, Line: [paying('105', 5)] },
    ['620', 'Payment.Line.LinkedTxn.TxnId', 'TxnID Cannot Be Linked : 105'],
  ],
  [
    "a parent's payment for a customer billed by itself",
    'payment',
    { ...PAY, CustomerRef: ref('2'), Line: [paying('104', 5)] },
    ['620', 'Payment.Line.LinkedTxn.TxnId', 'TxnID Cannot Be Linked : 104'],
  ],
  [
    'lines of a payment changed without its customer',
    'payment',
    { Id: '102', ...EDIT, Line: [paying('101', 5)] },
    ['2020', 'Payment', 'Required parameter CustomerRef is missing in the request'],
  ],
  [
    'a payment that pays given to another customer',
    'payment',
    { Id: '102', ...EDIT, CustomerRef: ref('5') },
    [
      '6000',
      '',
      "Business Validation Error: You can't link a payment from a sub customer to an invoice for a different sub customer.  Uncheck the credit or edit the credit payment to be the parent customer.",
    ],
  ],
  [
    'a bill payment of no lines',
    'billpayment',
    { VendorRef: ref('8'), TotalAmt: 5, ...check('1') },
    ['2020', 'Line', 'Required parameter Line is missing in the request'],
  ],
  [
    'a bill payment that says no way of paying',
    'billpayment',
    OWED,
    [
      '2020',
      'CheckPayment/CreditCardPayment',
      'Required parameter CheckPayment/CreditCardPayment is missing in the request',
    ],
  ],
  [
    'a bill paid from rent',
    'billpayment',
    { ...OWED, ...check('14') },
    ['6430', '', WRONG_ACCOUNT],
  ],
  [
    "another vendor's bill",
    'billpayment',
    { ...OWED, VendorRef: ref('7'), ...check('1') },
    ['620', 'BillPayment.Line.LinkedTxn.TxnId', 'TxnID Cannot Be Linked : 110'],
  ],
  [
    'lines of a bill payment changed without its vendor',
    'billpayment',
    { Id: '111', ...EDIT, Line: [paying('109', 5, 'Bill')] },
    ['2020', 'BillPayment', 'Required parameter VendorRef is missing in the request'],
  ],
]

// What a sandbox company did with the writes it took.
async function sandbox(): Promise<void> {
  await reset()
  const untouched = await everything()
  for (const [what, path, body, words] of SAID)
    eq(`in its words: ${what}`, fault(await api('POST', `/${path}`, body)), words)
  const system = await api('POST', '/bill?operation=void', { Id: '110', SyncToken: '0' })
  eq(
    'a void of a bill fails inside QuickBooks',
    [system.status, obj(arr(obj(system.body.Fault).Error)[0]).code ?? null],
    [200, '10000'],
  )
  eq('and wrote nothing', (await everything()) === untouched, true)

  const over = await post('payment', {
    CustomerRef: ref('1'),
    TotalAmt: 300,
    Line: [paying('103', 300)],
  })
  eq(
    'more than an invoice owes is kept as spare',
    [over.UnappliedAmt ?? null, obj(arr(over.Line)[0]).Amount ?? null],
    [50, 250],
  )
  const none = await post('payment', { ...PAY, Line: [paying('103', 20)] })
  eq(
    'and all of it where nothing is owed',
    [none.UnappliedAmt ?? null, none.Line ?? null],
    [10, []],
  )
  await agrees('payments past what is owed')
  await post('invoice', { Id: '103', SyncToken: '99' }, '?operation=delete')
  const spare = await get('payment', str(over.Id))
  eq(
    'a paid invoice is deleted at any version, and its payment is spare',
    [
      codeOf(await api('GET', '/invoice/103')),
      spare.UnappliedAmt ?? null,
      spare.SyncToken ?? null,
      (await get('customer', '1')).Balance ?? null,
    ],
    ['610', 300, '1', -310],
  )
  await agrees('a paid invoice deleted')
  const twice = await post('payment', {
    CustomerRef: ref('5'),
    TotalAmt: 6,
    Line: [paying('106', 2), paying('106', 4)],
  })
  eq(
    'of two lines on one invoice the last counts',
    [twice.UnappliedAmt ?? null, arr((await get('payment', str(twice.Id))).Line).length],
    [2, 1],
  )
  const owing = await post('invoice', { ...ONE, PrivateNote: 'first' })
  const voids = async (SyncToken: string): Promise<JsonValue> =>
    (await post('invoice', { Id: str(owing.Id), SyncToken }, '?operation=void')).PrivateNote ?? null
  eq(
    'a void goes before the note',
    [await voids('0'), await voids('1')],
    ['Voided - first', 'Voided - Voided - first'],
  )
  for (const [said, TxnDate] of [
    ['2026-13-01', '2026-06-30'],
    ['soon', '2026-06-30'],
    ['', '2026-06-30'],
    ['2026-05-04T10:00:00Z', '2026-05-04'],
  ])
    eq(
      `a date of '${String(said)}'`,
      (await post('invoice', { ...ONE, TxnDate: String(said) })).TxnDate,
      String(TxnDate),
    )
  const { DetailType, ...bare } = {
    Amount: 5,
    DetailType: 'SalesItemLineDetail',
    SalesItemLineDetail: {},
  }
  const unnamed = await post('invoice', { ...ONE, Line: [{ ...bare, DetailType }] })
  eq(
    'a sale that names no item is of the first',
    [
      unnamed.TotalAmt ?? null,
      obj(obj(obj(arr(unnamed.Line)[0]).SalesItemLineDetail).ItemRef).value ?? null,
    ],
    [5, '1'],
  )
  eq(
    'an invoice made here can be paid online',
    [unnamed.AllowOnlinePayment ?? null, unnamed.AllowOnlinePayPalPayment ?? null],
    [true, false],
  )
  await post('invoice', { ...ONE, DocNumber: 'GR-7' })
  eq(
    'a number of letters is not counted on',
    (await post('invoice', ONE)).DocNumber,
    String(Number(unnamed.DocNumber) + 1),
  )

  const last = await post('invoice', ONE)
  await post('invoice', { Id: str(last.Id), SyncToken: '0' }, '?operation=delete')
  await api('POST', '/invoice', { ...ONE, TotalAmt: 1, Line: [sale('1', 1, 99_999_999_999)] })
  eq(
    'the number of a deleted invoice is not given again, and a refused one takes none',
    (await post('invoice', ONE)).DocNumber,
    String(Number(last.DocNumber) + 1),
  )

  // Bills.
  const bill = await post('bill', { VendorRef: ref('9'), Line: [expense('14', 100)] })
  const id = str(bill.Id)
  eq('a bill line says it links nothing', obj(arr(bill.Line)[0]).LinkedTxn ?? null, [])
  const paid = async (TotalAmt: number, Amount: number): Promise<Obj> =>
    post('billpayment', {
      VendorRef: ref('9'),
      TotalAmt,
      ...check('7'),
      Line: [paying(id, Amount, 'Bill')],
    })
  const [above, below] = [await paid(10, 20), await paid(50, 30)]
  eq(
    'a check is for its lines or more, and one from a card is no check',
    [
      above.TotalAmt ?? null,
      below.TotalAmt ?? null,
      [above.PayType ?? null, above.CheckPayment ?? null],
      (await get('bill', id)).Balance ?? null,
      (await get('vendor', '9')).Balance ?? null,
    ],
    [20, 50, ['CreditCard', null], 50, 30],
  )
  await agrees('checks that do not add up')
  const wrong = {
    Amount: 15,
    DetailType: 'ItemBasedExpenseLineDetail',
    ItemBasedExpenseLineDetail: { ItemRef: ref('3'), Qty: 2, UnitPrice: 7 },
  }
  eq(
    'a bill line need not multiply',
    (await post('bill', { VendorRef: ref('9'), Line: [wrong] })).TotalAmt,
    15,
  )
  const dated = await post('bill', {
    VendorRef: ref('9'),
    TxnDate: '2026-06-01',
    Line: [expense('14', 1)],
  })
  const undated = await post('bill', {
    Id: str(dated.Id),
    SyncToken: '0',
    VendorRef: ref('9'),
    Line: [expense('14', 1)],
  })
  eq(
    'a bill saved whole without its dates keeps the day it is due',
    [undated.TxnDate ?? null, undated.DueDate ?? null],
    ['2026-06-30', '2026-06-01'],
  )
  await post('bill', { Id: id, SyncToken: '99' }, '?operation=delete')
  eq(
    'a paid bill is deleted too',
    [
      (await get('billpayment', str(below.Id))).Line ?? null,
      codeOf(await api('GET', `/bill/${id}`)),
    ],
    [[], '610'],
  )
  await agrees('a paid bill deleted')

  // Names.
  await post('customer', { DisplayName: 'Maple School', ParentRef: ref('1'), Job: true })
  const vendor = await post('vendor', { DisplayName: 'Bark', Hue: 1 })
  eq(
    'a vendor takes a field that is none, and starts at no rate',
    [vendor.Hue ?? null, vendor.BillRate ?? null, vendor.CostRate ?? null],
    [null, 0, 0],
  )
  await post('vendor', { Id: str(vendor.Id), SyncToken: '0', sparse: true, Active: false })
  eq(
    'an update of an inactive vendor brings it back, even one of nothing',
    [
      (await post('vendor', { Id: str(vendor.Id), SyncToken: '1', sparse: true, Hue: 2 })).Active ??
        null,
    ],
    [true],
  )
  eq(
    'the name on a check is the parts, or the first 110 of the whole',
    [
      (await post('customer', { DisplayName: 'Trail  ', GivenName: 'Ann' })).PrintOnCheckName ??
        null,
      str((await post('customer', { DisplayName: 'x'.repeat(200) })).PrintOnCheckName).length,
    ],
    ['Ann', 110],
  )
  const kinds = async (AccountType: string): Promise<JsonValue> =>
    (await post('account', { Name: `A ${AccountType}`, AccountType })).AccountSubType ?? null
  eq(
    'an account of no detail type is given the first of its type',
    [await kinds('Bank'), await kinds('Expense'), await kinds('Income')],
    ['CashOnHand', 'Travel', 'OtherPrimaryIncome'],
  )
  const typed = await post('account', { Name: 'Trips', AccountSubType: 'Travel' })
  const kept = await post('account', { Id: str(typed.Id), ...EDIT, AccountType: 'Income' })
  eq(
    'a detail type says the type, which then stays',
    [typed.AccountType ?? null, kept.AccountType ?? null, kept.SyncToken ?? null],
    ['Expense', 'Expense', '0'],
  )
  await post('item', { Id: '3', ...EDIT, Active: false })
  eq(
    'an inactive item is not sold',
    fault(await api('POST', '/invoice', { ...ONE, Line: [sale('3', 1, 5)] })),
    [
      '2500',
      '',
      'Invalid Reference Id : Product/Service assigned to this transaction has been deleted. Before you can modify this transaction, you must restore Potting soil (deleted).',
    ],
  )
  const idle = await post('customer', { DisplayName: 'Idle' })
  const free = await post('invoice', { CustomerRef: ref(str(idle.Id)), Line: [sale('1', 0, 5)] })
  await post('customer', { Id: str(idle.Id), ...EDIT, Active: false })
  eq(
    "an inactive customer's invoice is not deleted",
    fault(await api('POST', '/invoice?operation=delete', { Id: str(free.Id), SyncToken: '0' })),
    [
      '2500',
      '',
      'Invalid Reference Id : Customer assigned to this transaction has been deleted. Before you can modify this transaction, you must restore Idle (deleted).',
    ],
  )
}

// Whatever is read can be sent back whole, and is then no change.
async function echoes(): Promise<void> {
  await reset()
  const before = await everything()
  for (const kind of [
    'Customer',
    'Vendor',
    'Item',
    'Account',
    'Invoice',
    'Payment',
    'Bill',
    'BillPayment',
  ])
    for (const row of arr(obj((await ask(`select * from ${kind}`)).body.QueryResponse)[kind]))
      await post(kind.toLowerCase(), obj(row))
  eq('every record sent back as it was read changes nothing', (await everything()) === before, true)
  for (const [kind, id, body] of [
    ['Item', '3', { ...(await get('item', '3')), ParentRef: null }],
    ['Customer', '2', { Id: '2', SyncToken: '0', sparse: true, Notes: null, BillAddr: null }],
  ] as [string, string, Obj][])
    eq(
      `clearing what a ${kind} never had changes nothing`,
      (await post(kind.toLowerCase(), body)).SyncToken,
      (await get(kind.toLowerCase(), id)).SyncToken ?? null,
    )
  eq('nor did that', (await everything()) === before, true)

  // A name may grow past the limit by the mark it is given, or be copied to a shorter field.
  const named = await post('account', { Name: 'x'.repeat(95), AccountType: 'Expense' })
  const hidden = await post('account', { ...named, Active: false })
  eq(
    'a long name marked inactive can come back',
    (await post('account', { ...hidden, Active: true })).Name,
    'x'.repeat(95),
  )
  const wide = await post('customer', { DisplayName: 'y'.repeat(111) })
  eq(
    'a long name copied to the check can be edited',
    (await post('customer', { ...wide, Notes: 'z' })).Notes,
    'z',
  )

  const OtherContactInfo = [{ Type: 'TelephoneNumber', Telephone: { FreeFormNumber: '1' } }]
  const told = await post('vendor', { DisplayName: 'Told', OtherContactInfo })
  eq('a field the books never read is kept as sent', told.OtherContactInfo, OtherContactInfo)
  const charge = { CcExpiryMonth: 12, CreditChargeResponse: { Status: 'Completed' } }
  const { CreditCardPayment } = await post('payment', { ...PAY, CreditCardPayment: charge })
  eq('however deep', CreditCardPayment, charge)
  eq(
    'the detail type of undeposited funds stays when left out',
    (
      await post('account', {
        Id: '4',
        SyncToken: '0',
        Name: 'Undeposited',
        AccountType: 'Other Current Asset',
      })
    ).AccountSubType,
    'UndepositedFunds',
  )
  eq('no answer holds a null', (await everything()).includes('null'), false)
}

// Money in unusual order: what one write leaves is where the next begins.
async function combinations(): Promise<void> {
  await reset()
  const money = async (kind: string, id: string, field: string): Promise<JsonValue> =>
    (await get(kind, id))[field] ?? null
  const worth = await money('customer', '2', 'BalanceWithJobs')
  const [line] = arr(await money('payment', '107', 'Line')).map(obj)
  const open = obj(arr(obj(line?.LineEx).any)[1]).value ?? null
  eq(
    "a parent's balance counts its jobs, and a payment says what it met",
    [worth, open],
    [120, { Name: 'txnOpenBalance', Value: '200.00' }],
  )
  const discounted = await post('invoice', {
    CustomerRef: ref('5'),
    Line: [sale('1', 1, 75), sale('1', -1, 10)],
  })
  eq('a line below zero comes off', discounted.TotalAmt, 65)
  const third = {
    Amount: '1.005',
    DetailType: 'SalesItemLineDetail',
    SalesItemLineDetail: { ItemRef: ref('1') },
  }
  eq(
    'half a cent rounds up',
    (await post('invoice', { CustomerRef: ref('5'), Line: [third] })).TotalAmt,
    1.01,
  )

  for (const id of ['116', '117'])
    eq(
      `payment ${id}`,
      (await post('payment', { CustomerRef: ref('1'), TotalAmt: 100, Line: [paying('103', 100)] }))
        .Id,
      id,
    )
  await post('invoice', { Id: '103', SyncToken: '2', sparse: true, Line: [sale('1', 2, 75)] })
  eq(
    'a cut invoice gives back from its newest payment',
    [await money('payment', '116', 'UnappliedAmt'), await money('payment', '117', 'UnappliedAmt')],
    [0, 50],
  )
  await post('payment', { Id: '116', SyncToken: '0', sparse: true, PrivateNote: 'first' })
  eq(
    'a payment saved again is no newer',
    arr(await money('invoice', '103', 'LinkedTxn')).map((one) => obj(one).TxnId ?? null),
    ['116', '117'],
  )
  await agrees('two payments and a cut')

  await post('bill', {
    Id: '109',
    SyncToken: '1',
    sparse: true,
    VendorRef: ref('7'),
    Line: [expense('16', 50)],
  })
  eq(
    'so does a cut bill',
    [await money('bill', '109', 'Balance'), await money('vendor', '7', 'Balance')],
    [0, -50],
  )
  await agrees('a cut bill')
  const paid = await get('billpayment', '111')
  eq(
    'its payment can still be saved',
    (await post('billpayment', { ...paid, PrivateNote: 'x' })).SyncToken,
    '2',
  )
  eq(
    'and its total be put at what it pays, but not under',
    [
      (await post('billpayment', { Id: '111', SyncToken: '2', sparse: true, TotalAmt: 60 }))
        .TotalAmt ?? null,
      (await post('billpayment', { Id: '111', SyncToken: '3', sparse: true, TotalAmt: 20 }))
        .TotalAmt ?? null,
    ],
    [60, 50],
  )
  await agrees('a bill payment put right')
  await post('billpayment', { Id: '111', SyncToken: '4' }, '?operation=update&include=void')
  eq(
    'a voided bill payment',
    [await money('billpayment', '111', 'TotalAmt'), await money('bill', '109', 'Balance')],
    [0, 50],
  )
  await post('billpayment', {
    VendorRef: ref('8'),
    TotalAmt: 45,
    ...card('7'),
    Line: [paying('110', 45, 'Bill')],
  })
  eq('a card payment is linked as a check is', await money('bill', '110', 'LinkedTxn'), [
    { TxnId: '118', TxnType: 'BillPaymentCheck' },
  ])

  const changed = async (kind: string, id: string): Promise<string> =>
    str(obj(await money(kind, id, 'MetaData')).LastUpdatedTime).slice(0, 10)
  eq(
    'neither has changed yet',
    [await changed('invoice', '104'), await changed('customer', '3')],
    ['2026-06-05', '2025-01-01'],
  )
  const second = await post('account', { Name: 'Trade Payables', AccountType: 'Accounts Payable' })
  const there = { APAccountRef: ref(str(second.Id)) }
  const other = await post('bill', { VendorRef: ref('8'), ...there, Line: [expense('14', 100)] })
  const billed = str(other.Id)
  await post('billpayment', {
    VendorRef: ref('8'),
    TotalAmt: 100,
    ...check('1'),
    Line: [paying(billed, 100, 'Bill')],
  })
  const owes = async (): Promise<JsonValue[]> => [
    await money('bill', billed, 'Balance'),
    await money('account', str(second.Id), 'CurrentBalance'),
  ]
  eq('a bill is paid out of its own payables account', await owes(), [0, 0])
  await post('bill', {
    Id: billed,
    SyncToken: '1',
    sparse: true,
    VendorRef: ref('8'),
    APAccountRef: ref('6'),
  })
  eq('and still is when the bill moves to another', await owes(), [0, 0])
  await agrees('two payables accounts')
  const noted = await post('invoice', {
    CustomerRef: ref('5'),
    Line: [sale('1', 1, 75), { Amount: 100, DetailType: 'DescriptionOnly', Description: 'Thanks' }],
  })
  eq(
    'a note line has no amount',
    [obj(arr(noted.Line)[1]).Amount ?? null, noted.TotalAmt ?? null],
    [null, 75],
  )

  await post('customer', { Id: '3', SyncToken: '0', sparse: true, BillWithParent: true })
  const both = await post('payment', {
    CustomerRef: ref('2'),
    TotalAmt: 130,
    Line: [paying('104', 120)],
  })
  eq(
    "a parent's payment counts for the sub-customer, and the rest for itself",
    [
      await money('customer', '2', 'Balance'),
      await money('customer', '3', 'Balance'),
      await money('customer', '2', 'BalanceWithJobs'),
    ],
    [-10, 0, -10],
  )
  eq(
    'and by age',
    (await report('AgedReceivables?report_date=2026-06-30')).filter((line) =>
      /Maple|East/.test(line),
    ),
    ['Maple School|-10.00|||||-10.00'],
  )
  eq(
    'and moves the time of both',
    [await changed('invoice', '104'), await changed('customer', '3')],
    ['2026-06-30', '2026-06-30'],
  )
  const given = await post('payment', {
    Id: both.Id ?? '',
    SyncToken: '0',
    sparse: true,
    CustomerRef: ref('3'),
  })
  eq(
    "a payment can move to its invoice's own customer",
    [given.UnappliedAmt ?? null, await money('customer', '3', 'Balance')],
    [10, -10],
  )
  await post('payment', { Id: both.Id ?? '', SyncToken: '1', sparse: true, CustomerRef: ref('2') })
  await post('customer', {
    Id: '3',
    SyncToken: '1',
    sparse: true,
    ParentRef: null,
    Job: false,
  })
  const kept = await post('payment', {
    Id: both.Id ?? '',
    SyncToken: '2',
    sparse: true,
    PrivateNote: 'x',
  })
  eq(
    'a payment outlives the tie it was made under',
    [kept.SyncToken ?? null, kept.UnappliedAmt ?? null],
    ['3', 10],
  )
  await agrees("a parent's payment after the parting")

  await post('payment', { CustomerRef: ref('4'), TotalAmt: 75 })
  await post('customer', { Id: '4', SyncToken: '0', sparse: true, Active: 'false' })
  eq(
    'an invoice of an inactive customer can be edited',
    (await post('invoice', { Id: '105', SyncToken: '0', sparse: 'true', DocNumber: 77 })).DocNumber,
    '77',
  )
  await post('invoice', { CustomerRef: ref('1'), DocNumber: '2001', Line: [sale('1', 1, 75)] })
  await post('invoice', { CustomerRef: ref('1'), DocNumber: '2000', Line: [sale('1', 1, 75)] })
  eq(
    'the next number skips one in use',
    (await post('invoice', { CustomerRef: ref('1'), Line: [sale('1', 1, 75)] })).DocNumber,
    '2002',
  )
  const petty = await post('account', {
    Name: 'Petty Cash',
    AccountType: 'Bank',
    ParentRef: ref('1'),
  })
  const small = await post('payment', {
    CustomerRef: ref('5'),
    TotalAmt: 7,
    DepositToAccountRef: ref(str(petty.Id)),
    Line: [paying('106', 0)],
  })
  const bank = await get('account', '1')
  eq(
    'a sub-account counts in the one above it',
    Number(bank.CurrentBalanceWithSubAccounts) - Number(bank.CurrentBalance),
    7,
  )
  eq(
    'a line of nothing links nothing',
    [small.Line ?? null, await money('invoice', '106', 'LinkedTxn')],
    [[], []],
  )
  await agrees('a long day')
}

async function payments(): Promise<void> {
  await reset()
  const paid = await post('payment', {
    CustomerRef: ref('1'),
    TotalAmt: 300,
    Line: [paying('103', 200)],
  })
  eq(
    'a payment leaves what it does not apply',
    [paid.UnappliedAmt ?? null, obj(paid.DepositToAccountRef).value ?? null],
    [100, '4'],
  )
  const after = await get('invoice', '103')
  eq(
    'the invoice shows it, one version on',
    [after.Balance ?? null, after.SyncToken ?? null, after.LinkedTxn ?? null],
    [50, '1', [{ TxnId: '114', TxnType: 'Payment' }]],
  )
  eq(
    'the customer owes less, at the version it had',
    [(await get('customer', '1')).Balance ?? null, await versionOf('customer', '1')],
    [-50, '0'],
  )
  await agrees('a payment')

  const refused = async (kind: string, body: Obj): Promise<string> =>
    codeOf(await api('POST', `/${kind}`, body))
  eq(
    'more applied than received',
    fault(
      await api('POST', '/payment', {
        CustomerRef: ref('1'),
        TotalAmt: 1,
        Line: [paying('103', 2)],
      }),
    ),
    [
      '6000',
      '',
      "Business Validation Error: The Amount Received (plus credits) can't be less than the selected charges. Also, the selected charges can't be less than the selected credits.",
    ],
  )
  eq(
    "another customer's invoice",
    await refused('payment', { CustomerRef: ref('1'), TotalAmt: 5, Line: [paying('105', 5)] }),
    '620',
  )
  eq(
    'a deposit to an account that takes none',
    await refused('payment', {
      CustomerRef: ref('1'),
      TotalAmt: 5,
      DepositToAccountRef: ref('14'),
    }),
    '6430',
  )
  eq('a payment of no amount', await refused('payment', { CustomerRef: ref('1') }), '6000')
  await post('customer', { Id: '3', SyncToken: '0', sparse: true, BillWithParent: true })
  const parent = await post('payment', {
    CustomerRef: ref('2'),
    TotalAmt: 120,
    Line: [paying('104', 120)],
  })
  eq(
    "a parent pays its sub-customer's invoice",
    [(await get('invoice', '104')).Balance ?? null, parent.UnappliedAmt ?? null],
    [0, 0],
  )
  await agrees("a parent's payment")

  // The payment read back and saved again, with the links it was sent with.
  const same = await post('payment', await get('payment', '114'))
  eq(
    'a payment sent back changes nothing',
    [same.SyncToken ?? null, await versionOf('invoice', '103')],
    ['0', '1'],
  )
  await post('payment', {
    Id: '114',
    SyncToken: '0',
    sparse: true,
    CustomerRef: ref('1'),
    Line: [paying('103', 250)],
  })
  eq(
    'more applied within the same payment',
    [(await get('invoice', '103')).Balance ?? null, await versionOf('invoice', '103')],
    [0, '2'],
  )

  await post('invoice', { Id: '103', SyncToken: '2', sparse: true, Line: [sale('1', 1, 75)] })
  const trimmed = await get('payment', '114')
  eq(
    'an invoice cut below what is paid gives the rest back',
    [
      (await get('invoice', '103')).Balance ?? null,
      await versionOf('invoice', '103'),
      trimmed.UnappliedAmt ?? null,
      trimmed.SyncToken ?? null,
    ],
    [0, '3', 225, '2'],
  )
  await agrees('a cut invoice')

  const voided = await post('invoice', { Id: '103', SyncToken: '3' }, '?operation=void')
  eq(
    'a void empties it',
    [
      voided.TotalAmt ?? null,
      voided.Balance ?? null,
      voided.PrivateNote ?? null,
      voided.SyncToken ?? null,
      voided.LinkedTxn ?? null,
      obj(obj(arr(voided.Line)[0]).SalesItemLineDetail).Qty ?? null,
    ],
    [0, 0, 'Voided', '4', [], 0],
  )
  const freed = await get('payment', '114')
  eq(
    'and frees its payment',
    [freed.UnappliedAmt ?? null, freed.Line ?? null, freed.SyncToken ?? null],
    [300, [], '3'],
  )
  await agrees('a voided invoice')
  eq(
    'which the ledger still lists, at nothing',
    (await report('GeneralLedger?date_macro=All&customer=1')).filter((one) =>
      one.includes('|1002|'),
    ),
    [
      '2026-03-02|Invoice|1002|Birch Cafe|Voided|Services|.00|.00',
      '2026-03-02|Invoice|1002|Birch Cafe||Accounts Receivable (A/R)|.00|300.00',
    ],
  )
  await post('payment', {
    Id: '114',
    SyncToken: '3',
    sparse: true,
    TotalAmt: 75,
    CustomerRef: ref('5'),
    Line: [paying('106', 75)],
  })
  eq(
    'a payment moved to another customer',
    [(await get('customer', '1')).Balance ?? null, (await get('customer', '5')).Balance ?? null],
    [0, 0],
  )
  await agrees('a moved payment')
  eq(
    'a payment deleted',
    await post('payment', { Id: '114', SyncToken: '4' }, '?operation=delete'),
    { domain: 'QBO', status: 'Deleted', Id: '114' },
  )
  eq(
    'leaves the invoice owed again',
    [
      (await get('invoice', '106')).Balance ?? null,
      await versionOf('invoice', '106'),
      codeOf(await api('GET', '/payment/114')),
    ],
    [75, '2', '610'],
  )
  await post('payment', { CustomerRef: ref('5'), TotalAmt: 75, Line: [paying('106', 75)] })
  eq(
    'and it can be paid again',
    [
      (await get('invoice', '106')).Balance ?? null,
      (await get('invoice', '106')).LinkedTxn ?? null,
    ],
    [0, [{ TxnId: '116', TxnType: 'Payment' }]],
  )
  await post('payment', { Id: '116', SyncToken: '0' }, '?operation=update&include=void')
  eq(
    'a voided payment',
    [(await get('payment', '116')).TotalAmt ?? null, (await get('invoice', '106')).Balance ?? null],
    [0, 75],
  )
  await agrees('a voided payment')

  await post('payment', { Id: '107', SyncToken: '0', sparse: true, PrivateNote: 'x' })
  await post('invoice', {
    Id: '104',
    SyncToken: String(await versionOf('invoice', '104')),
    sparse: true,
    CustomerRef: ref('4'),
  })
  eq(
    'an invoice moved to another customer is unpaid',
    [
      (await get('invoice', '104')).Balance ?? null,
      (await get('payment', '107')).UnappliedAmt ?? null,
      (await get('payment', '115')).UnappliedAmt ?? null,
    ],
    [200, 80, 120],
  )
  await agrees('a moved invoice')

  const check = { CheckPayment: { BankAccountRef: ref('1') }, PayType: 'Check' }
  const out = await post('billpayment', {
    VendorRef: ref('8'),
    TotalAmt: 45,
    ...check,
    Line: [paying('110', 45, 'Bill')],
  })
  eq(
    'a bill paid in part',
    [
      (await get('bill', '110')).Balance ?? null,
      (await get('account', '1')).CurrentBalance ?? null,
    ],
    [100, 4255],
  )
  eq(
    'a way of paying that is none',
    await refused('billpayment', {
      VendorRef: ref('8'),
      TotalAmt: 5,
      PayType: 'Cash',
      Line: [paying('110', 5, 'Bill')],
    }),
    '2010',
  )
  await post('billpayment', {
    VendorRef: ref('8'),
    TotalAmt: 100,
    PayType: 'CreditCard',
    CreditCardPayment: { CCAccountRef: ref('7') },
    Line: [paying('110', 100, 'Bill')],
  })
  await agrees('bills paid by check and by card')
  await post('billpayment', { Id: out.Id ?? '', SyncToken: '0' }, '?operation=delete')
  eq(
    'a deleted bill payment',
    [(await get('bill', '110')).Balance ?? null, await versionOf('bill', '110')],
    [45, '3'],
  )
  await agrees('a deleted bill payment')
}

async function reports(): Promise<void> {
  await reset()
  eq('profit and loss', await report('ProfitAndLoss?start_date=2026-01-01&end_date=2026-06-30'), [
    'Income|',
    'Sales of Product Income|225.00',
    'Services|425.00',
    'Total Income|650.00',
    'Cost of Goods Sold|',
    'Cost of Goods Sold|145.44',
    'Total Cost of Goods Sold|145.44',
    'Gross Profit|504.56',
    'Expenses|',
    'Rent or Lease|900.00',
    'Utilities|30.00',
    'Gas and Electric|120.44',
    'Total Utilities|150.44',
    'Total Expenses|1050.44',
    'Net Operating Income|-545.88',
    'Net Income|-545.88',
  ])
  const empty = (
    await api('GET', '/reports/ProfitAndLoss?start_date=2024-01-01&end_date=2024-01-31')
  ).body
  eq(
    'an empty one says so, and has no amounts to show',
    [
      arr(obj(empty.Header).Option)[1] ?? null,
      lines(empty.Rows ?? {}),
      arr(obj(empty.Columns).Column).length,
    ],
    [
      { Name: 'NoReportData', Value: 'true' },
      [
        ...['Income', 'Total Income', 'Gross Profit', 'Expenses', 'Total Expenses'],
        ...['Net Operating Income', 'Net Income'],
      ],
      1,
    ],
  )
  eq(
    'an empty balance sheet keeps its headings',
    await report('BalanceSheet?start_date=2024-01-01&end_date=2024-01-31'),
    [
      ...['ASSETS', 'TOTAL ASSETS', 'LIABILITIES AND EQUITY', 'Liabilities', 'Total Liabilities'],
      ...['Equity', 'Retained Earnings', 'Net Income', 'Total Equity'],
      'TOTAL LIABILITIES AND EQUITY',
    ],
  )
  const sheet = await report('BalanceSheet')
  eq(
    'last year is in retained earnings',
    [
      amountOf(sheet, 'Retained Earnings'),
      amountOf(sheet, 'Net Income'),
      amountOf(sheet, 'TOTAL ASSETS'),
    ],
    ['300.00', '-545.88', '16950.00'],
  )
  const past = await report('BalanceSheet?start_date=2025-01-01&end_date=2025-12-31')
  eq(
    'and in that year is its income',
    [amountOf(past, 'Retained Earnings'), amountOf(past, 'Net Income')],
    ['', '300.00'],
  )

  eq(
    'an account in the general ledger',
    await report('GeneralLedger?start_date=2026-06-01&end_date=2026-06-30&account=1,7'),
    [
      'Checking|||||||',
      'Beginning Balance|||||||5300.00',
      '2026-06-03|Check|202|Hill Landlord|June rent|Rent or Lease|-900.00|4400.00',
      '2026-06-08|Bill Payment (Check)|201|Alder Power||Accounts Payable (A/P)|-100.00|4300.00',
      'Total for Checking||||||-1000.00|',
      'Visa|||||||',
      '2026-06-15|Expense||Stone Yard||-Split-|30.44|30.44',
      'Total for Visa||||||30.44|',
    ],
  )
  eq(
    'income starts again each year, and cents have no zero before them',
    [
      (await report('GeneralLedger?start_date=2026-01-01&end_date=2026-01-31&account=12')).length,
      amountOf(
        await report('GeneralLedger?start_date=2026-06-01&end_date=2026-06-15&account=13'),
        '2026-06-15',
      ),
      (await report('GeneralLedger?start_date=2026-06-15&end_date=2026-06-15&account=13'))[2] ??
        null,
    ],
    [0, '145.44', '2026-06-15|Expense||Stone Yard|Twine|Visa|.44|145.44'],
  )
  const utilities = async (end: string): Promise<string[]> => {
    const all = await report(`GeneralLedger?start_date=2026-05-01&end_date=${end}`)
    return all.slice(all.indexOf('Utilities|||||||'))
  }
  eq('an account with lines of its own and accounts under it', await utilities('2026-06-30'), [
    'Utilities|||||||',
    '2026-06-15|Expense||Stone Yard||Visa|30.00|30.00',
    'Total for Utilities||||||30.00|',
    'Gas and Electric|||||||',
    '2026-05-15|Bill|AP-77|Alder Power|May power|Accounts Payable (A/P)|120.44|120.44',
    'Total for Gas and Electric||||||120.44|',
    'Total for Utilities with sub-accounts||||||150.44|',
  ])
  eq(
    'and with none of its own',
    (await utilities('2026-05-31')).filter((one) => one.includes('Utilities')),
    ['Utilities|||||||', 'Total for Utilities||||||120.44|'],
  )
  const heading = async (end: string): Promise<JsonValue> => {
    const { body } = await api(
      'GET',
      `/reports/GeneralLedger?start_date=2026-05-01&end_date=${end}`,
    )
    const last = obj(arr(obj(body.Rows).Row).at(-1))
    return arr(obj(last.Header).ColData)[0] ?? null
  }
  eq(
    'which leaves its heading without an id',
    [await heading('2026-06-30'), await heading('2026-05-31')],
    [{ value: 'Utilities', id: '15' }, { value: 'Utilities' }],
  )
  eq(
    'one customer in the general ledger',
    (
      await report('GeneralLedger?start_date=2026-06-01&end_date=2026-06-30&customer=4&account=3')
    ).slice(1, -1),
    [
      "2026-06-10|Invoice|1004|O'Dell Orchard||Sales of Product Income|125.00|125.00",
      "2026-06-12|Payment|5503|O'Dell Orchard||Undeposited Funds|-50.00|75.00",
    ],
  )

  eq(
    'one vendor in the general ledger',
    (
      await report('GeneralLedger?start_date=2026-06-01&end_date=2026-06-30&vendor=8&account=6')
    ).slice(1, -1),
    ['2026-06-01|Bill|SY-9|Stone Yard||Cost of Goods Sold|145.00|145.00'],
  )
  eq('what is owed by age', await report('AgedReceivables?report_date=2026-06-30'), [
    'Birch Cafe||||250.00||250.00',
    'Maple School||||||',
    'East Field|||120.00|||120.00',
    'Total Maple School|0.00|0.00|120.00|0.00|0.00|120.00',
    'MN Rentals|75.00|||||75.00',
    "O'Dell Orchard||75.00||||75.00",
    'TOTAL|75.00|75.00|120.00|250.00|0.00|520.00',
  ])
  eq(
    'a payment made later does not count yet',
    amountOf(await report('AgedReceivables?report_date=2026-06-04'), 'East Field'),
    '200.00',
  )
  eq(
    'but does in a balance, which is what is open now of what was dated by then',
    [
      amountOf(await report('CustomerBalance?report_date=2026-06-04'), 'East Field'),
      amountOf(await report('CustomerBalance?report_date=2026-06-04'), 'TOTAL'),
    ],
    ['120.00', '370.00'],
  )
  eq('one customer by age', await report('AgedReceivables?report_date=2026-06-30&customer=5'), [
    'MN Rentals|75.00|||||75.00',
    'TOTAL|75.00|0.00|0.00|0.00|0.00|75.00',
  ])
  eq(
    'a customer comes with those under it',
    await report('AgedReceivables?report_date=2026-06-30&customer=2'),
    [
      'Maple School||||||',
      'East Field|||120.00|||120.00',
      'Total Maple School|0.00|0.00|120.00|0.00|0.00|120.00',
      'TOTAL|0.00|0.00|120.00|0.00|0.00|120.00',
    ],
  )
  eq(
    'what vendors cost',
    await report('VendorExpenses?start_date=2026-06-01&end_date=2026-06-30'),
    ['Hill Landlord|900.00', 'Stone Yard|175.44', 'TOTAL|1075.44'],
  )
  await post('bill', { VendorRef: ref('8'), TxnDate: '2024-02-01', Line: [expense('12', 40)] })
  const { body: bought } = await api(
    'GET',
    '/reports/VendorExpenses?start_date=2024-02-01&end_date=2024-02-29',
  )
  eq(
    'a purchase counts whatever kind of income or expense it is booked to',
    [lines(bought.Rows ?? {}), arr(obj(bought.Columns).Column)[1] ?? null],
    [
      ['Stone Yard|40.00', 'TOTAL|40.00'],
      { ColTitle: 'Total', ColType: 'Money', MetaData: [{ Name: 'ColKey', Value: 'total' }] },
    ],
  )
  for (const [path, columns] of [
    ['AgedReceivables?customer=99', 7],
    ['CustomerBalance?customer=99', 1],
    ['VendorExpenses?vendor=99', 1],
  ] as const) {
    const { body } = await api('GET', `/reports/${path}`)
    eq(
      `nothing to report: ${path}`,
      [body.Rows ?? null, arr(obj(body.Columns).Column).length],
      [{ Row: [] }, columns],
    )
  }
  eq(
    'the ages have titles',
    arr(obj((await api('GET', '/reports/AgedPayables')).body.Columns).Column).map(
      (one) => obj(one).ColTitle ?? null,
    ),
    ['', 'Current', '1 - 30', '31 - 60', '61 - 90', '91 and Over', 'Total'],
  )
  const headers = async (path: string): Promise<JsonValue> => {
    const { StartPeriod, EndPeriod, DateMacro } = obj(
      (await api('GET', `/reports/${path}`)).body.Header,
    )
    return [StartPeriod ?? null, EndPeriod ?? null, DateMacro ?? null]
  }
  eq(
    'the dates a report has by itself',
    [await headers('ProfitAndLoss'), await headers('GeneralLedger')],
    [
      ['2026-01-01', '2026-06-30', 'this calendar year-to-date'],
      ['2026-06-01', '2026-06-30', 'this month-to-date'],
    ],
  )
  for (const [path, want] of [
    ['ProfitAndLoss?date_macro=Last%20Month', ['2026-05-01', '2026-05-31', 'last month']],
    ['ProfitAndLoss?date_macro=next%20month', ['2026-07-01', '2026-07-31', 'next month']],
    ['ProfitAndLoss?date_macro=This%20Week', ['2026-06-28', '2026-07-04', 'this week']],
    [
      'ProfitAndLoss?date_macro=Last%20Fiscal%20Quarter',
      ['2026-01-01', '2026-03-31', 'last calendar quarter'],
    ],
    ['ProfitAndLoss?date_macro=All', [null, null, 'all']],
    ['ProfitAndLoss?start_date=2026-02-01', await headers('ProfitAndLoss')],
    ['ProfitAndLoss?end_date=2026-02-01', await headers('ProfitAndLoss')],
    ['ProfitAndLoss?start_date=2026-02-01&end_date=2026-01-01', ['2026-01-01', '2026-02-01', null]],
    ['AgedReceivables', ['2026-06-30', '2026-06-30', 'today']],
    ['AgedReceivables?date_macro=Yesterday', ['2026-06-29', '2026-06-29', 'yesterday']],
    ['AgedReceivables?report_date=2026-05-31', [null, '2026-05-31', null]],
    ['CustomerBalance', [null, null, 'all']],
    ['CustomerBalance?report_date=2026-05-31', [null, '2026-05-31', null]],
  ] as [string, JsonValue][])
    eq(`the dates of ${path}`, await headers(path), want)
  eq(
    'all dates takes in every year',
    amountOf(await report('ProfitAndLoss?date_macro=All'), 'Total Income'),
    '910.00',
  )
  eq(
    'a day past the end of its month runs on into the next',
    amountOf(await report('AgedReceivables?report_date=2026-05-35'), 'East Field'),
    '200.00',
  )
  for (const [path, option] of [
    ['CustomerBalance', 'summarize_column_by=Month'],
    ['VendorBalance', 'accounting_method=Cash'],
    ['GeneralLedger', 'summarize_column_by=Month'],
  ] as const)
    eq(`${path} ignores ${option}`, await report(`${path}?${option}`), await report(path))
  const { Header: aged = null } = (
    await api('GET', '/reports/AgedReceivables?summarize_column_by=Month')
  ).body
  eq('an aging report only repeats it', obj(aged).SummarizeColumnsBy ?? null, 'Month')
  for (const path of [
    'ProfitAndLoss?accounting_method=Cash',
    'ProfitAndLoss?summarize_column_by=Month',
    'ProfitAndLoss?date_macro=Next%204%20Weeks',
    'VendorExpenses?summarize_column_by=Month',
    'GeneralLedger?accounting_method=Cash',
    'AgedReceivables?aging_period=15',
    'AgedReceivables?num_periods=6',
    'GeneralLedger?columns=tx_date',
    'CashFlow',
  ])
    eq(`not served: ${path}`, codeOf(await api('GET', `/reports/${path}`)), '500')
  for (const [path, want] of [
    [
      'AgedReceivables?report_date=junk',
      ['2020', 'report_date', 'Required parameter junk is missing in the request'],
    ],
    [
      'ProfitAndLoss?date_macro=This%20Year',
      ['2170', 'date_macro', 'Invalid Enumeration : This Year'],
    ],
    [
      'ProfitAndLoss?accounting_method=Barter',
      ['2170', 'accounting_method', 'Invalid Enumeration : {0}'],
    ],
    [
      'ProfitAndLoss?accounting_method=accrual',
      ['2170', 'accounting_method', 'Invalid Enumeration : {0}'],
    ],
    [
      'CustomerBalance?summarize_column_by=month',
      ['2170', 'summarize_column_by', 'Invalid Enumeration : month'],
    ],
    [
      'profitandloss',
      [
        '5020',
        'ReportName',
        'Permission Denied Error : To access this, sign in again or contact an administrator.',
      ],
    ],
  ] as [string, JsonValue][])
    eq(`refused: ${path}`, fault(await api('GET', `/reports/${path}`)), want)
  const failed = await api('GET', '/reports/ProfitAndLoss?start_date=junk&end_date=2026-01-01')
  const broken = obj(failed.body.Fault)
  eq(
    'a day that is none fails in a body, not in the status',
    [failed.status, broken.type ?? null, obj(arr(broken.Error)[0]).code ?? null],
    [200, 'SystemFault', '10000'],
  )
  await reset({ fixture: 'v1', epoch: '2026-03-31T18:00:00Z' })
  eq(
    'a last month to date ends with a shorter month',
    await headers('ProfitAndLoss?date_macro=last%20month-to-date'),
    ['2026-02-01', '2026-02-28', 'last month-to-date'],
  )
}

// A seed whose books don't stand is refused, naming the record.
async function seeds(): Promise<void> {
  const tables = loadFixture('quickbooks', 'v1', fixtures())
  const records = arr(tables.records).map(obj)
  const seeded = (id: string, data: Obj, more: Obj[] = []): Promise<Answer> => {
    const changed = records.map((row) =>
      row.id === id ? { ...row, data: { ...obj(row.data), ...data } } : row,
    )
    const world = { tables: { ...tables, records: [...changed, ...more] } }
    return call('POST', '/reset', { epoch: EPOCH, world })
  }
  const split = (accountId: string, PostingType: string, Amount: number, customer = ''): Obj => ({
    Amount,
    DetailType: 'JournalEntryLineDetail',
    JournalEntryLineDetail: {
      PostingType,
      AccountRef: ref(accountId),
      ...(customer === '' ? {} : { Entity: { Type: 'Customer', EntityRef: ref(customer) } }),
    },
  })
  const links = ['105', '777'].map((TxnId) => ({ TxnId, TxnType: 'Invoice' }))
  const debit = {
    Amount: 5,
    JournalEntryLineDetail: { PostingType: 'Debit', AccountRef: ref('1') },
  }
  for (const [what, id, data] of [
    ['a journal entry out of balance', '100', { Line: [debit] }],
    [
      "a receivable that is nobody's",
      '100',
      { Line: [split('3', 'Debit', 5), split('17', 'Credit', 5)] },
    ],
    ['an invoice to nobody', '103', { CustomerRef: ref('77') }],
    ['an invoice of no date', '101', { TxnDate: '' }],
    ['an invoice of less than was paid', '101', { Line: [sale('1', 1, 75)] }],
    ['a bill payment of less than its lines', '111', { TotalAmt: 50 }],
    ['a payment on no invoice', '107', { Line: [paying('999', 5)] }],
    ['an expense from no account', '113', { AccountRef: ref('999') }],
    ['a customer under itself', '3', { ParentRef: ref('3') }],
    ['a customer under nobody', '3', { ParentRef: ref('77') }],
    ['terms that are not there', '104', { SalesTermRef: ref('77') }],
    ['a payment of less than nothing', '108', { Line: [paying('105', -5)] }],
    ['a payment on two at once', '108', { Line: [{ ...paying('105', 5), LinkedTxn: links }] }],
    ["a customer's payment on a bill", '108', { Line: [paying('105', 5, 'Bill')] }],
    [
      'a sale of no item',
      '105',
      {
        Line: [
          {
            Amount: 145,
            DetailType: 'SalesItemLineDetail',
            SalesItemLineDetail: { ItemRef: ref('77'), ItemAccountRef: ref('12') },
          },
        ],
      },
    ],
  ] as [string, string, Obj][]) {
    const answer = await seeded(id, data)
    eq(
      `not a seed: ${what}`,
      [answer.status, JSON.stringify(answer.body).includes(id)],
      [400, true],
    )
  }
  const odd = { Address: 'a@example.com; b@example.com' }
  const note = {
    DetailType: 'SalesItemLineDetail',
    Description: 'as agreed',
    SalesItemLineDetail: {},
  }
  await seeded('103', {
    BillEmail: odd,
    EInvoiceStatus: 'NotSent',
    Line: [sale('1', 1, 75), note, { DetailType: 'DescriptionOnly', Description: 'thanks' }],
  })
  const old = await get('invoice', '103')
  eq('an invoice may hold lines that are notes', old.TotalAmt ?? null, 75)
  eq(
    'what a seed holds that nobody could send is no bar to a change',
    [
      (await post('invoice', old)).SyncToken ?? null,
      (await post('invoice', { ...old, sparse: true, PrivateNote: 'x' })).SyncToken ?? null,
      obj(
        (
          await post('invoice', {
            Id: '103',
            SyncToken: '1',
            sparse: true,
            BillEmail: { Address: 'a@example.com' },
          })
        ).BillEmail,
      ).Address ?? null,
      codeOf(
        await api('POST', '/invoice', { ...old, SyncToken: '2', BillEmail: { Address: 'nope' } }),
      ),
    ],
    ['0', '1', 'a@example.com', '2210'],
  )
  const emptied = await post('invoice', { Id: '103', SyncToken: '2' }, '?operation=void')
  eq(
    'a void leaves a note as it was, so the invoice can be sent back',
    [
      arr(emptied.Line).map((one) => obj(one).Amount ?? null),
      (await post('invoice', emptied)).SyncToken ?? null,
      (await post('invoice', { ...emptied, PrivateNote: 'x' })).TotalAmt ?? null,
    ],
    [[0, null, null, 0], '3', 0],
  )
  await reset()
  const { DocNumber: following = null } = await post('invoice', ONE)
  await reset()
  for (const { kind, id, syncToken = 0 } of records)
    if (kind === 'Invoice')
      await post('invoice', { Id: str(id), SyncToken: String(syncToken) }, '?operation=delete')
  eq(
    'a number goes on from a seed whose invoices are gone',
    (await post('invoice', ONE)).DocNumber,
    following,
  )
  await seeded('113', { Credit: true, EntityRef: {} })
  eq('a card credit', amountOf(await report('BalanceSheet'), 'Total Credit Cards'), '-30.44')
  eq('an expense with no vendor', amountOf(await report('VendorExpenses'), ''), '-30.44')
  await reset()
  for (const [day, want] of [
    ['9999-12-32', '520.00'],
    ['0099-12-31', 'none'],
  ])
    eq(
      `what is owed at ${String(day)}`,
      amountOf(await report(`CustomerBalance?report_date=${String(day)}`), 'TOTAL'),
      want,
    )
  eq(
    'a balance sheet of all dates splits past profit at today',
    await report('BalanceSheet?date_macro=All'),
    await report('BalanceSheet'),
  )
  const totals = async (when: string): Promise<string[]> => [
    amountOf(await report(`BalanceSheet?${when}`), 'TOTAL ASSETS'),
    amountOf(await report(`CustomerBalance?${when}`), 'TOTAL'),
    ...(await report(`AgedReceivables?${when}`)).slice(-1),
  ]
  const [assets = ''] = await totals('date_macro=Today')
  await post('invoice', { ...ONE, TxnDate: '2027-01-15' })
  eq('an invoice dated ahead is not owed today', await totals('date_macro=Today'), [
    assets,
    '520.00',
    'TOTAL|75.00|75.00|120.00|250.00|0.00|520.00',
  ])
  eq('but is on all dates, and not late', await totals('date_macro=All'), [
    (Number(assets) + 75).toFixed(2),
    '595.00',
    'TOTAL|150.00|75.00|120.00|250.00|0.00|595.00',
  ])
  await reset()
  await post('account', { Id: '10', SyncToken: '0', sparse: true, Name: 'Kept Profit' })
  eq(
    'an empty balance sheet names the account past profit is kept in',
    (await report('BalanceSheet?start_date=1901-01-01&end_date=1901-01-02'))[6],
    'Kept Profit',
  )
  const under = await post('account', {
    Name: 'Held Back',
    AccountType: 'Equity',
    AccountSubType: 'PartnersEquity',
    ParentRef: ref('10'),
  })
  await post('bill', { VendorRef: ref('7'), Line: [expense(str(under.Id), 9)] })
  eq(
    'and names it once where only an account under it holds any',
    (await report('BalanceSheet?vendor=7')).filter((one) => one.startsWith('Kept Profit')).length,
    1,
  )
  await seeded('113', { PurchaseEx: { any: [] } })
  eq(
    'a purchase that states no type is found by how it was paid',
    await listed("select * from Purchase where PaymentType = 'CreditCard'"),
    ['113'],
  )
  await seeded('107', { PrivateNote: 'By hand' })
  eq(
    "a payment's note is on the account it went to and not on what was owed",
    (await report('GeneralLedger?start_date=2026-06-05&end_date=2026-06-05')).filter((one) =>
      one.includes('|Payment|'),
    ),
    [
      '2026-06-05|Payment|5502|Maple School:East Field||Undeposited Funds|-80.00|370.00',
      '2026-06-05|Payment|5502|Maple School:East Field|By hand|Accounts Receivable (A/R)|80.00|80.00',
    ],
  )
  await seeded('100', { Line: [split('1', 'Debit', 5), split('9', 'Credit', 5)] })
  eq(
    'a journal line says it is split, even in two',
    (await report('GeneralLedger?date_macro=All&account=9')).filter((one) =>
      one.includes('Journal'),
    ),
    ['2025-01-01|Journal Entry|1|||-Split-|5.00|5.00'],
  )
  for (const [Value, PaymentType, name, found] of [
    ['54', 'Cash', 'Expense', []],
    ['31', 'Cash', 'Cash Expense', ['113']],
    ['1', 'CreditCard', 'Credit Card Expense', ['113']],
  ] as [string, string, string, string[]][]) {
    const PurchaseEx = { any: [{ value: { Name: 'TxnType', Value } }] }
    await seeded('113', { PurchaseEx, PaymentType })
    const ledger = await report('GeneralLedger?date_macro=All&account=7')
    eq(
      `a purchase of type ${Value}, in the ledger and by how it was paid`,
      [
        ledger.some((one) => one.startsWith(`2026-06-15|${name}|`)),
        await listed("select * from Purchase where PaymentType in ('Cash', 'CreditCard')"),
        (await firstOf("select TotalAmt from Purchase where Id = '113'")).PurchaseEx ?? null,
      ],
      [true, found, PurchaseEx],
    )
  }
  await seeded('1', { FiscalYearStartMonth: 'April', CompanyName: 'Fernhill' })
  const { Header } = (await api('GET', '/reports/ProfitAndLoss?date_macro=this%20fiscal%20year'))
    .body
  eq('a fiscal year from April', obj(Header).StartPeriod, '2026-04-01')
  await seeded('10', { AccountSubType: 'PartnersEquity' })
  eq(
    'past income without an account for it',
    amountOf(await report('BalanceSheet'), 'Retained Earnings'),
    '300.00',
  )
  await seeded('1', { SalesFormsPrefs: { CustomTxnNumbers: true } })
  eq(
    'no number where the company gives its own',
    (await post('invoice', ONE)).DocNumber ?? null,
    null,
  )

  const warned = { NameValue: [{ Name: 'WarnDuplicateBillNumber', Value: 'true' }] }
  await seeded('1', { OtherPrefs: warned, SalesFormsPrefs: { CustomTxnNumbers: true } })
  eq(
    'a number in use, where the company is warned of one',
    [
      fault(await api('POST', '/invoice', { ...ONE, DocNumber: '1002' })),
      codeOf(await api('POST', '/bill', { ...BILL, DocNumber: 'AP-77' })),
      (await post('invoice', { ...ONE, DocNumber: '1002' }, '?include=allowduplicatedocnum'))
        .DocNumber ?? null,
    ],
    [
      [
        '6140',
        '',
        'Duplicate Document Number Error : You must specify a different number. This number has already been used. DocNumber=1002 is assigned to TxnType=Invoice with TxnId=103',
      ],
      '6140',
      '1002',
    ],
  )

  await seeded('1', { SalesFormsPrefs: { AutoApplyCredit: true } })
  const credit = async (id: string): Promise<JsonValue[]> => [
    (await get('payment', id)).UnappliedAmt ?? null,
    (await get('payment', id)).SyncToken ?? null,
  ]
  const sold = await post('invoice', { CustomerRef: ref('4'), Line: [sale('1', 1, 75)] })
  eq(
    'spare money goes to a new invoice by itself',
    [sold.Balance ?? null, sold.SyncToken ?? null, sold.LinkedTxn ?? null, await credit('108')],
    [25, '1', [{ TxnId: '108', TxnType: 'Payment' }], [0, '1']],
  )
  const later = await post('payment', { CustomerRef: ref('4'), TotalAmt: 30 })
  const noted = await post('invoice', {
    Id: str(sold.Id),
    SyncToken: '1',
    sparse: true,
    PrivateNote: 'x',
  })
  eq('but not to one that was there', [later.UnappliedAmt ?? null, noted.Balance ?? null], [30, 25])
  const raised = await post('invoice', {
    Id: str(sold.Id),
    SyncToken: '2',
    sparse: true,
    Line: [sale('1', 2, 75)],
  })
  eq('until its total moves', [raised.Balance ?? null, raised.SyncToken ?? null], [70, '4'])
  await agrees('spare money applied')

  const at120 = { createdAt: '2026-06-20T10:00:00-07:00', updatedAt: '2026-06-20T10:00:00-07:00' }
  const Line = [
    split('3', 'Debit', 10, '1'),
    split('3', 'Debit', 20, '4'),
    split('17', 'Credit', 30),
  ]
  await seeded('', {}, [
    { kind: 'JournalEntry', id: '120', ...at120, data: { TxnDate: '2026-06-20', Line } },
  ])
  eq(
    'other income is in net income',
    amountOf(await report('ProfitAndLoss'), 'Net Income'),
    '-515.88',
  )
  const owing = await report('CustomerBalance')
  eq(
    'one entry may owe for two customers',
    [amountOf(owing, 'Birch Cafe'), amountOf(owing, "O'Dell Orchard")],
    ['260.00', '95.00'],
  )

  // Seeded ids may be words, which a write names as it does a number.
  const named = (kind: string, id: string, data: Obj): Obj => ({ kind, id, ...at120, data })
  const bought = {
    Amount: 40,
    DetailType: 'AccountBasedExpenseLineDetail',
    AccountBasedExpenseLineDetail: { AccountRef: ref('15') },
  }
  await seeded('', {}, [
    named('Customer', 'CUST-9', { DisplayName: 'Fern House' }),
    named('Vendor', 'VEND-9', { DisplayName: 'Larch Repairs' }),
    named('Invoice', 'INV-9', {
      TxnDate: '2026-06-20',
      CustomerRef: ref('CUST-9'),
      Line: [sale('1', 1, 25)],
    }),
  ])
  const CustomerRef = ref('CUST-9')
  const VendorRef = ref('VEND-9')
  const invoice = await post('invoice', { CustomerRef, Line: [sale('1', 1, 60)] })
  await post('payment', {
    CustomerRef,
    TotalAmt: 75,
    Line: [paying('INV-9', 25), paying(str(invoice.Id), 50)],
  })
  const bill = await post('bill', { VendorRef, Line: [bought] })
  await post('billpayment', {
    VendorRef,
    TotalAmt: 30,
    PayType: 'Check',
    CheckPayment: { BankAccountRef: ref('1') },
    Line: [{ Amount: 30, LinkedTxn: [{ TxnId: bill.Id ?? '', TxnType: 'Bill' }] }],
  })
  eq(
    'ids that are words',
    [
      (await get('invoice', 'INV-9')).Balance ?? null,
      (await get('customer', 'CUST-9')).Balance ?? null,
      (await get('vendor', 'VEND-9')).Balance ?? null,
      await listed("select * from Invoice where CustomerRef = 'CUST-9' and Balance > '0'"),
      amountOf(await report('CustomerBalance?customer=CUST-9'), 'Fern House'),
    ],
    [0, 10, 10, [invoice.Id ?? null], '10.00'],
  )
  const nobody = await api('POST', '/invoice', { CustomerRef: ref('CUST-8'), Line: [] })
  eq('a word that is no id', codeOf(nobody), '2090')
  await agrees('words for ids')

  const ids = ['10', '1x'].map((id) => named('Customer', id, { DisplayName: `Number ${id}` }))
  for (const more of [ids, [...ids].reverse()]) {
    await seeded('2', { DisplayName: 'a'.repeat(100) }, more)
    eq(
      'ids that are words come after the numbers',
      await listed('select * from Customer orderby Id'),
      ['1', '2', '3', '4', '5', '10', '1x'],
    )
  }
  eq(
    'a pattern of many parts is matched at once',
    await listed(`select * from Customer where DisplayName like '${'%a'.repeat(12)}b'`),
    [],
  )
  eq(
    'and finds what it fits',
    await listed(`select * from Customer where DisplayName like '${'%a'.repeat(12)}_%'`),
    ['2'],
  )
  await seeded('2', { DisplayName: 'İ' })
  eq(
    'a letter that is longer in lower case is still one',
    await listed(`select * from Customer where DisplayName like '_'`),
    ['2'],
  )

  await seeded('110', { PrivateNote: 'Gravel for the yard' })
  for (const [sql, ids] of [
    ["select * from Bill where PrivateNote like '%gravel%'", ['110']],
    ["select * from Bill where PrivateNote like 'gravel'", []],
    ["select * from Bill where PrivateNote = 'gravel for the yard'", ['110']],
    ["select * from Bill where PrivateNote != 'x'", ['109', '110']],
    ["select * from Bill where PrivateNote = ''", []],
    ['select * from Bill orderby PrivateNote', ['110', '109']],
    ['select * from Bill orderby PrivateNote desc', ['109', '110']],
  ] as [string, string[]][])
    eq(sql, await listed(sql), ids)
  await reset({ fixture: 'v1', tenants: ['one', 'two'] })
  const at = `/v3/company/${REALM}`
  await call('POST', `${at}/customer`, { DisplayName: 'Only One' }, 'simworld-one')
  const counted = await Promise.all(
    ['one', 'two'].map((name) =>
      call('POST', `${at}/query`, 'select count(*) from Customer', `simworld-${name}`),
    ),
  )
  eq(
    'two accounts keep their own books',
    counted.map(({ body }) => obj(body.QueryResponse).totalCount ?? null),
    [6, 5],
  )
}

export async function selftest(): Promise<void> {
  const sim = await simOf(serving('quickbooks', '--fixture-root', fixtures()))
  endpoint = sim.endpoint
  try {
    await requests()
    await queries()
    await lists()
    await sales()
    await refusals()
    await sandbox()
    await echoes()
    await combinations()
    await payments()
    await reports()
    await seeds()
  } finally {
    sim.child.kill()
  }
  passed('quickbooks')
}
