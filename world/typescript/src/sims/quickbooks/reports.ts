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

import { all, arr, obj, str } from '../../engine/index.ts'
import type { JsonValue } from '../../engine/index.ts'
import { addDays, grouped, isDay, refId, stamp } from './books.ts'
import type { Fields, Row } from './books.ts'
import { Fault, missing, unsupported } from './faults.ts'
import { ACCOUNT_TYPES, carried, statedType } from './kinds.ts'
import type { Desk } from './writes.ts'

interface Period {
  start: string
  end: string
  macro?: string
}

// A period that begins and ends with the books.
const ALWAYS = { start: '1900-01-01', end: '9999-12-31', macro: 'all' }

interface Entry {
  txnKind: string
  txnId: string
  line: number
  date: string
  accountId: string
  cents: number
  nameKind: string
  nameId: string
  memo: string
}

interface Cell {
  value: string
  id?: string
}

const MONTHS =
  'January February March April May June July August September October November December'.split(' ')

// Options whose only served value is the one the report has by default, and
// options the sim doesn't serve at all.
const FIXED: Readonly<Record<string, string>> = {
  accounting_method: 'accrual',
  summarize_column_by: 'total',
  aging_method: 'report_date',
  sort_order: 'ascend',
  arpaid: 'unpaid',
  appaid: 'unpaid',
}
// What those options take, where a value that is none is told apart.
const CHOICES: Readonly<Record<string, readonly string[]>> = {
  accounting_method: ['Accrual', 'Cash'],
  summarize_column_by:
    'Total Month Week Days Quarter Year Customers Vendors Classes Departments Employees ProductsAndServices'.split(
      ' ',
    ),
}
// The options a report takes and then ignores.
const OWED = ['accounting_method', 'summarize_column_by']
const IGNORED: Readonly<Record<string, readonly string[]>> = {
  AgedPayables: OWED,
  AgedReceivables: OWED,
  CustomerBalance: OWED,
  GeneralLedger: ['summarize_column_by'],
  VendorBalance: OWED,
}
// The reports whose refusal of an option doesn't say which value it was.
const VAGUE = ['BalanceSheet', 'GeneralLedger', 'ProfitAndLoss']
const UNSERVED = [
  'account_type',
  'adjusted_gain_loss',
  'class',
  'columns',
  'department',
  'employee',
  'item',
  'qzurl',
  'sort_by',
  'source_account',
  'source_account_type',
]

function cell(value: string, id?: string): Cell {
  return id === undefined ? { value } : { value, id }
}

function money(cents: number): string {
  return (cents / 100).toFixed(2)
}

// The general ledger's own spelling, with no zero before the point.
function ledgerMoney(cents: number): string {
  return money(cents).replace(/^(-?)0\./, '$1.')
}

function section(more: Fields): Fields {
  return { ...more, type: 'Section' }
}

function cells(list: Cell[]): Fields {
  return { ColData: list.map((one) => ({ ...one })) }
}

function column(title: string, type: string, key?: string): Fields {
  return {
    ColTitle: title,
    ColType: type,
    ...(key === undefined ? {} : { MetaData: [{ Name: 'ColKey', Value: key }] }),
  }
}

function badValue(name: string, value: string): Fault {
  return new Fault('2170', 'Invalid Enumeration', `Invalid Enumeration : ${value}`, name)
}

function firstOf(day: string, months = 0): string {
  const at = new Date(`${day.slice(0, 7)}-01T00:00:00Z`)
  at.setUTCMonth(at.getUTCMonth() + months)
  return at.toISOString().slice(0, 10)
}

// The first day of the fiscal year `day` falls in.
function fiscalStart(day: string, first: number): string {
  const month = Number(day.slice(5, 7))
  return firstOf(day, -((month - first + 12) % 12))
}

// Today, this month, last fiscal quarter to date, and the like. A fiscal year
// that is the calendar's own is named so.
function macroPeriod(macro: string, today: string, first: number): Period {
  const text = macro.toLowerCase()
  if (text === 'today') return { start: today, end: today, macro: text }
  if (text === 'yesterday') {
    const day = addDays(today, -1)
    return { start: day, end: day, macro: text }
  }
  if (text === 'all') return ALWAYS
  if (text === 'next 4 weeks') throw unsupported(`the date_macro ${macro}`)
  const [, which, unit = '', toDate] =
    /^(this|last|next) (week|month|(?:fiscal|calendar) (?:quarter|year))(-to-date)?$/.exec(text) ??
    []
  if (which === undefined || (which === 'next' && toDate !== undefined))
    throw badValue('date_macro', macro)
  const ahead = which === 'next' ? 1 : which === 'last' ? -1 : 0
  if (unit === 'week') {
    const same = addDays(today, ahead * 7)
    const start = addDays(same, -new Date(`${same}T00:00:00Z`).getUTCDay())
    return { start, end: toDate === undefined ? addDays(start, 6) : same, macro: text }
  }
  const label = first === 1 ? text.replace('fiscal', 'calendar') : text
  const months = unit === 'month' ? 1 : unit.endsWith('quarter') ? 3 : 12
  const opening = unit.startsWith('calendar') ? 1 : first
  const into = (Number(today.slice(5, 7)) - opening + 12) % months
  const start = firstOf(today, ahead * months - into)
  const last = addDays(firstOf(start, months), -1)
  if (toDate === undefined) return { start, end: last, macro: label }
  if (ahead === 0) return { start, end: today, macro: label }
  const month = firstOf(today, -months)
  const end = addDays(month, Number(today.slice(8)) - 1)
  const monthEnd = addDays(firstOf(month, 1), -1)
  return { start, end: end < monthEnd ? end : monthEnd, macro: label }
}

class Report {
  private readonly query: URLSearchParams
  private readonly fiscal: number

  constructor(
    private readonly desk: Desk,
    report: string,
  ) {
    this.query = desk.ctx.query
    const company = desk.books.all('CompanyInfo')[0]?.data.FiscalYearStartMonth
    this.fiscal = Math.max(MONTHS.indexOf(str(company)), 0) + 1
    for (const [name, value] of Object.entries(FIXED)) {
      const asked = this.query.get(name)
      if (asked === null || asked === '') continue
      if (CHOICES[name]?.includes(asked) === false)
        throw badValue(name, VAGUE.includes(report) ? '{0}' : asked)
      if (asked.toLowerCase() === value || IGNORED[report]?.includes(name) === true) continue
      throw unsupported(`a report with ${name}=${asked}`)
    }
    for (const name of UNSERVED)
      if (this.query.has(name)) throw unsupported(`a report with ${name}`)
  }

  private macro(fallback: string): Period {
    return macroPeriod(this.query.get('date_macro') ?? fallback, this.desk.today, this.fiscal)
  }

  // The dates asked for, whichever is first, or the macro's, or the report's
  // own default. One date alone is ignored.
  private period(fallback: string): Period {
    const start = this.query.get('start_date') ?? ''
    const end = this.query.get('end_date') ?? ''
    if (start === '' || end === '') return this.macro(fallback)
    for (const day of [start, end])
      if (!isDay(day))
        throw new Fault(
          '10000',
          'An application error has occurred while processing your request',
          `System Failure Error: java.lang.IllegalArgumentException: Invalid format: "${day}"`,
          'SystemFailureError',
          true,
        )
    return start <= end ? { start, end } : { start: end, end: start }
  }

  // The day a report of what is owed is for, and what its header says of it.
  private asOf(fallback: string): { date: string; header: Fields; said: string } {
    const asked = this.query.get('report_date') ?? ''
    if (asked === '') {
      const period = this.macro(fallback)
      const said = period.macro === 'all' ? this.desk.today : period.end
      return { date: period.end, header: spanOf(period), said }
    }
    const [, year, month, day] = /^(\d{4})-(\d\d)-(\d\d)$/.exec(asked) ?? []
    if (year === undefined) throw missing(asked, 'report_date')
    // A day its month doesn't have runs on into the next.
    const ms = new Date(0).setUTCFullYear(Number(year), Number(month) - 1, Number(day))
    const date = new Date(ms).toISOString()
    return {
      date: date.startsWith('+') ? ALWAYS.end : date.slice(0, 10),
      header: { EndPeriod: asked },
      said: asked,
    }
  }

  private ids(name: string): string[] {
    const list = this.query.get(name) ?? ''
    return list.split(',').flatMap((id) => (id.trim() === '' ? [] : [id.trim()]))
  }

  // Every posting of a period.
  private posted(end: string, start = ''): Entry[] {
    return all<Entry>(
      this.desk.ctx.sql,
      `SELECT txnKind, txnId, line, date, accountId, cents, nameKind, nameId, memo
       FROM QuickBooksPosting WHERE tenant = ? AND date BETWEEN ? AND ? ORDER BY date, rowid`,
      this.desk.ctx.tenant,
      start,
      end,
    )
  }

  // Those of the customers, with any under them, or vendors asked for, or all of
  // them.
  private asked(rows: Entry[]): Entry[] {
    const named = [
      ...this.ids('customer').flatMap((id) => this.family(id)),
      ...this.ids('vendor').map((id) => `Vendor ${id}`),
    ]
    if (named.length === 0) return rows
    return rows.filter((row) => named.includes(`${row.nameKind} ${row.nameId}`))
  }

  private family(id: string): string[] {
    const row = this.desk.books.find('Customer', id)
    const under = row === null ? [] : this.desk.books.childrenOf(row)
    return [`Customer ${id}`, ...under.flatMap((child) => this.family(child.id))]
  }

  private header(name: string, more: Fields, options: Fields[], empty: boolean): Fields {
    const asked: Fields = {}
    for (const [param, key] of [
      ['customer', 'Customer'],
      ['vendor', 'Vendor'],
    ] as const) {
      const value = this.query.get(param)
      if (value) asked[key] = value
    }
    return {
      Time: stamp(this.desk.ms, this.desk.company.timeZone),
      ReportName: name,
      ...more,
      Currency: 'USD',
      ...asked,
      Option: [...options, { Name: 'NoReportData', Value: String(empty) }],
    }
  }

  private spanned(name: string, period: Period, empty: boolean, summarized = true): Fields {
    const { DateMacro, ...dates } = spanOf(period)
    return this.header(
      name,
      {
        ...(DateMacro === undefined ? {} : { DateMacro }),
        ReportBasis: 'Accrual',
        ...dates,
        ...(summarized ? { SummarizeColumnsBy: 'Total' } : {}),
      },
      name === 'ProfitAndLoss' || name === 'BalanceSheet'
        ? [{ Name: 'AccountingStandard', Value: 'GAAP' }]
        : [],
      empty,
    )
  }

  // Accounts of some types that sit at the top, each with those under it, by
  // name. `amounts` holds the ones the report has something to say about.
  private accountRows(types: readonly string[], amounts: Map<string, number>): Fields[] {
    const { books } = this.desk
    const rowsOf = (account: Row): { rows: Fields[]; total: number } => {
      const own = amounts.get(account.id)
      const under = this.byName(books.childrenOf(account)).map(rowsOf)
      const rows = under.flatMap((one) => one.rows)
      const name = books.ownName(account)
      const total = under.reduce((sum, one) => sum + one.total, own ?? 0)
      const head = [cell(name, account.id), cell(own === undefined ? '' : money(own))]
      if (rows.length === 0)
        return { rows: own === undefined ? [] : [{ ...cells(head), type: 'Data' }], total }
      return {
        rows: [
          section({
            Header: cells(head),
            Rows: { Row: rows },
            Summary: cells([cell(`Total ${name}`), cell(money(total))]),
          }),
        ],
        total,
      }
    }
    return this.top(types).flatMap((account) => rowsOf(account).rows)
  }

  private byName(rows: Row[]): Row[] {
    const name = (row: Row): string => this.desk.books.ownName(row).toLowerCase()
    return [...rows].sort((a, b) => (name(a) < name(b) ? -1 : 1))
  }

  private top(types: readonly string[]): Row[] {
    const accounts = this.desk.books
      .all('Account')
      .filter(({ data }) => types.includes(str(data.AccountType)) && refId(data.ParentRef) === '')
    return types.flatMap((type) =>
      this.byName(accounts.filter(({ data }) => data.AccountType === type)),
    )
  }

  // What each account comes to, as its own side states it.
  private sums(entries: Entry[]): Map<string, number> {
    const sums = new Map<string, number>()
    for (const { accountId, cents } of entries)
      sums.set(accountId, (sums.get(accountId) ?? 0) + this.stated(accountId, cents))
    return sums
  }

  private stated(accountId: string, cents: number): number {
    return ACCOUNT_TYPES[this.desk.books.accountType(accountId)]?.debit === true ? cents : 0 - cents
  }

  private sumOf(types: readonly string[], sums: Map<string, number>): number | undefined {
    const { books } = this.desk
    const held = [...sums].filter(([id]) => types.includes(books.accountType(id)))
    return held.length === 0 ? undefined : held.reduce((sum, [, cents]) => sum + cents, 0)
  }

  // Revenue less expense: what the accounts that start again each year come to.
  private profit(entries: Entry[]): number | undefined {
    const { books } = this.desk
    const mine = entries.filter((one) => !carried(books.accountType(one.accountId)))
    return mine.length === 0 ? undefined : mine.reduce((sum, one) => sum - one.cents, 0)
  }

  // A report with a column of amounts, which it has none of when it is empty.
  private byAccount(name: string, period: Period, rows: Fields[], empty: boolean): Fields {
    return {
      Header: this.spanned(name, period, empty),
      Columns: { Column: empty ? ACCOUNT_COLUMNS.slice(0, 1) : ACCOUNT_COLUMNS },
      Rows: { Row: empty ? rows.map(titled) : rows },
    }
  }

  profitAndLoss(): Fields {
    const period = this.period('this calendar year-to-date')
    const sums = this.sums(this.asked(this.posted(period.end, period.start)))
    const amount = (...types: string[]): number | undefined => this.sumOf(types, sums)
    const rows: Fields[] = []
    const detail = (title: string, group: string, type: string, always = false): void => {
      const total = amount(type)
      if (total === undefined && !always) return
      const inside = this.accountRows([type], sums)
      rows.push(
        section({
          Header: cells([cell(title), cell('')]),
          ...(inside.length > 0 ? { Rows: { Row: inside } } : {}),
          Summary: cells([cell(`Total ${title}`), cell(shown(total))]),
          group,
        }),
      )
    }
    const line = (title: string, group: string, total: number | undefined): void => {
      rows.push(section({ Summary: cells([cell(title), cell(shown(total))]), group }))
    }
    const less = (a?: number, b?: number): number | undefined =>
      a === undefined && b === undefined ? undefined : (a ?? 0) - (b ?? 0)
    const gross = less(amount('Income'), amount('Cost of Goods Sold'))
    const operating = less(gross, amount('Expense'))
    const other = less(amount('Other Income'), amount('Other Expense'))
    detail('Income', 'Income', 'Income', true)
    detail('Cost of Goods Sold', 'COGS', 'Cost of Goods Sold')
    line('Gross Profit', 'GrossProfit', gross)
    detail('Expenses', 'Expenses', 'Expense', true)
    line('Net Operating Income', 'NetOperatingIncome', operating)
    detail('Other Income', 'OtherIncome', 'Other Income')
    detail('Other Expenses', 'OtherExpenses', 'Other Expense')
    if (other !== undefined) line('Net Other Income', 'NetOtherIncome', other)
    const net = less(operating, other === undefined ? undefined : -other)
    line('Net Income', 'NetIncome', net)
    return this.byAccount('ProfitAndLoss', period, rows, net === undefined)
  }

  balanceSheet(): Fields {
    const { books } = this.desk
    const period = this.period('this calendar year-to-date')
    const entries = this.asked(this.posted(period.end))
    const sums = this.sums(entries)
    const until = period.macro === 'all' ? this.desk.today : period.end
    const year = fiscalStart(until, this.fiscal)
    const past = this.profit(entries.filter((one) => one.date < year))
    const current = this.profit(entries.filter((one) => one.date >= year))
    const retained = books
      .all('Account')
      .find(({ data }) => data.AccountSubType === 'RetainedEarnings')
    if (entries.length === 0)
      return this.byAccount(
        'BalanceSheet',
        period,
        noBalances(retained && [books.ownName(retained), retained.id]),
        true,
      )
    if (retained && past !== undefined) sums.set(retained.id, (sums.get(retained.id) ?? 0) + past)

    const group = (title: string, name: string, inside: Fields[], total: number): Fields[] =>
      inside.length === 0
        ? []
        : [
            section({
              Header: cells([cell(title), cell('')]),
              Rows: { Row: inside },
              Summary: cells([
                cell(title === title.toUpperCase() ? `TOTAL ${title}` : `Total ${title}`),
                cell(money(total)),
              ]),
              group: name,
            }),
          ]
    const accounts = (title: string, name: string, type: string): Fields[] =>
      group(title, name, this.accountRows([type], sums), this.sumOf([type], sums) ?? 0)
    const total = (...types: string[]): number => this.sumOf(types, sums) ?? 0

    const currentAssets = ['Bank', 'Accounts Receivable', 'Other Current Asset']
    const assets = [...currentAssets, 'Fixed Asset', 'Other Asset']
    const currentDebts = ['Accounts Payable', 'Credit Card', 'Other Current Liability']
    const debts = [...currentDebts, 'Long Term Liability']
    const equity = this.accountRows(['Equity'], sums)
    const listed = (row: Row): boolean =>
      sums.has(row.id) || books.childrenOf(row).some((child) => listed(child))
    if (retained && !listed(retained))
      equity.push({
        ...cells([cell(books.ownName(retained), retained.id), cell('')]),
        type: 'Data',
      })
    if (!retained && past !== undefined)
      equity.push({ ...cells([cell('Retained Earnings'), cell(money(past))]), type: 'Data' })
    equity.push({
      ...cells([cell('Net Income'), cell(shown(current))]),
      type: 'Data',
      group: 'NetIncome',
    })
    const worth = total('Equity') + (current ?? 0) + (retained ? 0 : (past ?? 0))
    const rows = [
      ...group(
        'ASSETS',
        'TotalAssets',
        [
          ...group(
            'Current Assets',
            'CurrentAssets',
            [
              ...accounts('Bank Accounts', 'BankAccounts', 'Bank'),
              ...accounts('Accounts Receivable', 'AR', 'Accounts Receivable'),
              ...accounts('Other Current Assets', 'OtherCurrentAssets', 'Other Current Asset'),
            ],
            total(...currentAssets),
          ),
          ...accounts('Fixed Assets', 'FixedAssets', 'Fixed Asset'),
          ...accounts('Other Assets', 'OtherAssets', 'Other Asset'),
        ],
        total(...assets),
      ),
      ...group(
        'LIABILITIES AND EQUITY',
        'TotalLiabilitiesAndEquity',
        [
          ...group(
            'Liabilities',
            'Liabilities',
            [
              ...group(
                'Current Liabilities',
                'CurrentLiabilities',
                [
                  ...accounts('Accounts Payable', 'AP', 'Accounts Payable'),
                  ...accounts('Credit Cards', 'CreditCards', 'Credit Card'),
                  ...accounts(
                    'Other Current Liabilities',
                    'OtherCurrentLiabilities',
                    'Other Current Liability',
                  ),
                ],
                total(...currentDebts),
              ),
              ...accounts('Long-Term Liabilities', 'LongTermLiabilities', 'Long Term Liability'),
            ],
            total(...debts),
          ),
          ...group('Equity', 'Equity', equity, worth),
        ],
        total(...debts) + worth,
      ),
    ]
    return this.byAccount('BalanceSheet', period, rows, false)
  }

  generalLedger(): Fields {
    const { books } = this.desk
    const period = this.period('this month-to-date')
    const posted = this.posted(period.end)
    const entries = this.asked(posted)
    const only = this.ids('account')
    const byTxn = grouped(posted, (one) => `${one.txnKind} ${one.txnId}`)
    const byAccount = grouped(entries, (one) => one.accountId)
    const year = fiscalStart(period.start, this.fiscal)
    const past = this.profit(entries.filter((one) => one.date < year)) ?? 0

    const line = (label: string, amount: string, balance: string, id?: string): Fields =>
      cells([
        cell(label, id),
        ...Array.from({ length: 5 }, () => cell('')),
        cell(amount),
        cell(balance),
      ])
    // One account's section, and what moved in it and in those under it.
    const sectionOf = (account: Row): { rows: Fields[]; moved?: number } => {
      const type = str(account.data.AccountType)
      const mine = byAccount.get(account.id) ?? []
      let balance = mine
        .filter((one) => one.date < period.start && (carried(type) || one.date >= year))
        .reduce((sum, one) => sum + this.stated(account.id, one.cents), 0)
      if (account.data.AccountSubType === 'RetainedEarnings') balance += past
      const shownHere = only.length === 0 || only.includes(account.id)
      const rows: Fields[] = []
      if (shownHere && balance !== 0)
        rows.push({ ...line('Beginning Balance', '', ledgerMoney(balance)), type: 'Data' })
      let moved: number | undefined
      for (const one of shownHere ? mine : []) {
        if (one.date < period.start) continue
        const cents = this.stated(account.id, one.cents)
        moved = (moved ?? 0) + cents
        balance += cents
        rows.push({
          ...cells([
            cell(one.date),
            cell(this.txnType(one), one.txnId),
            cell(this.number(one)),
            one.nameId === ''
              ? cell('', '')
              : cell(books.refName(one.nameKind, one.nameId) ?? '', one.nameId),
            cell(one.memo),
            this.split(one, byTxn.get(`${one.txnKind} ${one.txnId}`) ?? []),
            cell(ledgerMoney(cents)),
            cell(ledgerMoney(balance)),
          ]),
          type: 'Data',
        })
      }
      const name = books.ownName(account)
      const total = (label: string, cents: number | undefined): Fields =>
        line(`Total for ${label}`, cents === undefined ? '' : ledgerMoney(cents), '')
      const under: Fields[] = []
      let all = moved
      for (const child of this.byName(books.childrenOf(account))) {
        const one = sectionOf(child)
        under.push(...one.rows)
        if (one.moved !== undefined) all = (all ?? 0) + one.moved
      }
      if (rows.length === 0 && under.length === 0) return { rows }
      // Its own lines come with their own total where there are others under it.
      const both = rows.length > 0 && under.length > 0
      const own = both ? [section({ Rows: { Row: rows }, Summary: total(name, moved) })] : rows
      const whole = section({
        Header: line(name, '', '', rows.length === 0 ? undefined : account.id),
        Rows: { Row: [...own, ...under] },
        Summary: total(both ? `${name} with sub-accounts` : name, all),
      })
      return all === undefined ? { rows: [whole] } : { rows: [whole], moved: all }
    }
    const rows = this.top(Object.keys(ACCOUNT_TYPES)).flatMap((one) => sectionOf(one).rows)
    return {
      Header: this.spanned('GeneralLedger', period, rows.length === 0, false),
      Columns: { Column: LEDGER_COLUMNS },
      Rows: rows.length === 0 ? {} : { Row: rows },
    }
  }

  // The account on the other side of a posting: the transaction's own for a
  // line, and "-Split-" where there are several or in a journal entry.
  private split(one: Entry, whole: Entry[]): Cell {
    if (one.txnKind === 'JournalEntry') return cell('-Split-', '')
    const others = whole.filter(({ line }) => line !== one.line)
    const own = others.find(({ line }) => line === 0)
    const against = own ?? (others.length === 1 ? others[0] : undefined)
    if (against === undefined) return cell(others.length === 0 ? '' : '-Split-', '')
    return cell(this.desk.books.refName('Account', against.accountId) ?? '', against.accountId)
  }

  private txnType({ txnKind, txnId }: Entry): string {
    const data = this.desk.books.find(txnKind, txnId)?.data ?? {}
    if (txnKind === 'BillPayment')
      return data.PayType === 'CreditCard' ? 'Bill Payment (Credit Card)' : 'Bill Payment (Check)'
    if (txnKind === 'JournalEntry') return 'Journal Entry'
    if (txnKind !== 'Purchase') return txnKind
    if (data.Credit === true) return 'Credit Card Credit'
    return statedType(data) ?? (data.PaymentType === 'Check' ? 'Check' : 'Expense')
  }

  private number({ txnKind, txnId }: Entry): string {
    const data = this.desk.books.find(txnKind, txnId)?.data ?? {}
    return str(txnKind === 'Payment' ? data.PaymentRefNum : data.DocNumber)
  }

  aged(name: 'AgedReceivables' | 'AgedPayables'): Fields {
    for (const [option, served] of [
      ['aging_period', '30'],
      ['num_periods', '4'],
    ] as const)
      if ((this.query.get(option) ?? served) !== served)
        throw unsupported(`a report with ${option}=${String(this.query.get(option))}`)
    const kind = name === 'AgedReceivables' ? 'Customer' : 'Vendor'
    const asOf = this.asOf('today')
    const columns = AGES.map(([title, key]) => column(title, 'Money', key))
    // All dates takes in what is dated ahead, by its age today.
    const from = asOf.header.DateMacro === ALWAYS.macro ? this.desk.today : asOf.date
    return this.owing(name, kind, asOf, columns, (day) => {
      const late = (Date.parse(from) - Date.parse(day)) / 86_400_000
      return late <= 0 ? 0 : Math.min(Math.ceil(late / 30), 4)
    })
  }

  balances(name: 'CustomerBalance' | 'VendorBalance'): Fields {
    const kind = name === 'CustomerBalance' ? 'Customer' : 'Vendor'
    const asOf = this.asOf('all')
    return this.owing(name, kind, asOf, [], () => 0)
  }

  // What each customer owes, or each vendor is owed: the open part of every
  // transaction dated by a day, in the bucket its due date falls in, and the
  // total. By age it is what was open on that day, and else what is open now.
  private owing(
    name: string,
    kind: 'Customer' | 'Vendor',
    { date, header, said }: { date: string; header: Fields; said: string },
    buckets: Fields[],
    bucket: (day: string) => number,
  ): Fields {
    const { books } = this.desk
    const type = kind === 'Customer' ? 'Accounts Receivable' : 'Accounts Payable'
    const sign = kind === 'Customer' ? 1 : -1
    const width = Math.max(buckets.length, 1)
    const held = new Map<string, number[]>()
    const open = new Map<string, { nameId: string; cents: number; due: string; day: string }>()
    for (const one of this.asked(this.posted(buckets.length === 0 ? ALWAYS.end : date))) {
      if (one.nameKind !== kind || books.accountType(one.accountId) !== type) continue
      const key = `${one.txnKind} ${one.txnId} ${one.nameId}`
      const known = open.get(key)
      if (known) known.cents += sign * one.cents
      else {
        const due = str(books.find(one.txnKind, one.txnId)?.data.DueDate, one.date)
        open.set(key, { nameId: one.nameId, cents: sign * one.cents, due, day: one.date })
      }
    }
    // A payment counts against what it settles once both have happened.
    for (const one of [...books.linked().of.values()].flat()) {
      const owner = refId(books.find(one.txnKind, one.txnId)?.data[`${kind}Ref`])
      const payer = open.get(`${one.payKind} ${one.payId} ${owner}`)
      const paid = open.get(`${one.txnKind} ${one.txnId} ${owner}`)
      if (payer === undefined || paid === undefined) continue
      payer.cents += one.cents
      paid.cents -= one.cents
    }
    for (const { nameId, cents, due, day } of open.values()) {
      if (cents === 0 || day > date) continue
      const row = held.get(nameId) ?? Array.from({ length: width }, () => 0)
      const at = bucket(due)
      row[at] = (row[at] ?? 0) + cents
      held.set(nameId, row)
    }
    const add = (a: number[], b: number[]): number[] => a.map((one, i) => one + (b[i] ?? 0))
    const none = Array.from({ length: width }, () => 0)
    // The amounts, then their total unless there is only the one. A name with
    // nothing of its own has neither.
    const amounts = (row: number[] | undefined, blank: boolean): Cell[] => {
      const all = cell(shown(row?.reduce((sum, one) => sum + one, 0)))
      const each = (row ?? none).map((one) => cell(one === 0 && blank ? '' : money(one)))
      return buckets.length === 0 ? [all] : [...each, all]
    }
    const rowsOf = (row: Row, nested: boolean): { rows: Fields[]; total: number[] } => {
      const own = held.get(row.id)
      const under = this.byName(books.childrenOf(row)).map((child) => rowsOf(child, true))
      const inside = under.flatMap((one) => one.rows)
      const total = under.reduce((sum, one) => add(sum, one.total), own ?? none)
      const title = books.ownName(row)
      const head = cells([cell(title, row.id), ...amounts(own, true)])
      if (inside.length === 0) {
        if (own === undefined) return { rows: [], total }
        return { rows: [nested ? { ...head, type: 'Data' } : head], total }
      }
      const Summary = cells([cell(`Total ${title}`), ...amounts(total, false)])
      return { rows: [section({ Header: head, Rows: { Row: inside }, Summary })], total }
    }
    const tops = this.byName(books.all(kind).filter((row) => refId(row.data.ParentRef) === ''))
    const all = tops.map((row) => rowsOf(row, false))
    const rows = all.flatMap((one) => one.rows)
    const grand = all.reduce((sum, one) => add(sum, one.total), none)
    if (rows.length > 0)
      rows.push(
        section({
          Summary: cells([cell('TOTAL'), ...amounts(grand, false)]),
          group: 'GrandTotal',
        }),
      )
    const total = rows.length === 0 && buckets.length === 0 ? [] : [TOTAL]
    const summary = this.query.get('summarize_column_by') ?? ''
    const SummarizeColumnsBy = summary === '' ? 'Total' : summary
    return {
      Header: this.header(
        name,
        { ...header, ...(buckets.length === 0 ? {} : { SummarizeColumnsBy }) },
        [{ Name: 'report_date', Value: said }],
        rows.length === 0,
      ),
      Columns: { Column: [column('', kind), ...buckets, ...total] },
      Rows: { Row: rows },
    }
  }

  vendorExpenses(): Fields {
    const { books } = this.desk
    const period = this.period('this calendar year-to-date')
    const spent = new Map<string, number>()
    for (const one of this.asked(this.posted(period.end, period.start))) {
      const type = books.accountType(one.accountId)
      // A purchase counts on any account of income or expense, and a sale on none.
      const bought = one.txnKind === 'Bill' || one.txnKind === 'Purchase'
      const spends = bought ? !carried(type) : ACCOUNT_TYPES[type]?.classification === 'Expense'
      if (one.txnKind === 'Invoice' || !spends) continue
      const vendor = one.nameKind === 'Vendor' ? one.nameId : ''
      spent.set(vendor, (spent.get(vendor) ?? 0) + one.cents)
    }
    const rows: Fields[] = this.byName(books.all('Vendor')).flatMap((vendor) => {
      const cents = spent.get(vendor.id)
      if (cents === undefined) return []
      return [cells([cell(books.ownName(vendor), vendor.id), cell(money(cents))])]
    })
    const unnamed = spent.get('')
    if (unnamed !== undefined) rows.push(cells([cell(''), cell(money(unnamed))]))
    const total = [...spent.values()].reduce((sum, one) => sum + one, 0)
    if (rows.length > 0)
      rows.push(
        section({ Summary: cells([cell('TOTAL'), cell(money(total))]), group: 'GrandTotal' }),
      )
    return {
      Header: this.spanned('VendorExpenses', period, rows.length === 0),
      Columns: { Column: [column('', 'Vendor'), ...(rows.length === 0 ? [] : [TOTAL])] },
      Rows: { Row: rows },
    }
  }
}

function shown(cents: number | undefined): string {
  return cents === undefined ? '' : money(cents)
}

// What a header says of a period, which for all dates is only that.
function spanOf({ macro, start, end }: Period): Fields {
  return {
    ...(macro === undefined ? {} : { DateMacro: macro }),
    ...(macro === ALWAYS.macro ? {} : { StartPeriod: start, EndPeriod: end }),
  }
}

// A row down to its titles.
function titled(row: Fields): Fields {
  const first = (part: JsonValue): Fields => ({ ColData: arr(obj(part).ColData).slice(0, 1) })
  return {
    ...row,
    ...(row.Header === undefined ? {} : { Header: first(row.Header) }),
    ...(row.Summary === undefined ? {} : { Summary: first(row.Summary) }),
  }
}

// The balance sheet of books with nothing in them, row for row as QuickBooks
// states it.
function noBalances([retained, id]: [string, string?] = ['Retained Earnings']): Fields[] {
  const line = (title: string, more: Fields, id?: string): Fields => ({
    ...cells([cell(title, id)]),
    ...more,
  })
  const group = 'TotalLiabilitiesAndEquity'
  const equity = [
    line(retained, { type: 'Data' }, id),
    line('Net Income', { type: 'Data', group: 'NetIncome' }),
  ]
  const held = [
    {
      Header: line('Liabilities', {}),
      Summary: line('Total Liabilities', {}),
      type: 'Data',
      group: 'Liabilities',
    },
    section({ Header: line('Equity', {}), Rows: { Row: equity }, group: 'Equity' }),
    line('Total Equity', { type: 'Data', group: 'Equity' }),
  ]
  return [
    section({
      Header: line('ASSETS', {}),
      Summary: line('TOTAL ASSETS', {}),
      group: 'TotalAssets',
    }),
    section({ Header: line('LIABILITIES AND EQUITY', {}), Rows: { Row: held }, group }),
    line('TOTAL LIABILITIES AND EQUITY', { group }),
  ]
}

const AGES = [
  ['Current', 'current'],
  ['1 - 30', '0'],
  ['31 - 60', '1'],
  ['61 - 90', '2'],
  ['91 and Over', '3'],
] as const

const TOTAL = column('Total', 'Money', 'total')
const ACCOUNT_COLUMNS = [column('', 'Account', 'account'), TOTAL]

const LEDGER_COLUMNS = [
  column('Date', 'Date', 'tx_date'),
  column('Transaction Type', 'String', 'txn_type'),
  column('Num', 'String', 'doc_num'),
  column('Name', 'String', 'name'),
  column('Memo/Description', 'String', 'memo'),
  column('Split', 'String', 'split_acc'),
  column('Amount', 'Money', 'subt_nat_amount'),
  column('Balance', 'Money', 'rbal_nat_amount'),
]

const REPORTS: Readonly<Record<string, (report: Report) => Fields>> = {
  ProfitAndLoss: (report) => report.profitAndLoss(),
  BalanceSheet: (report) => report.balanceSheet(),
  GeneralLedger: (report) => report.generalLedger(),
  AgedReceivables: (report) => report.aged('AgedReceivables'),
  AgedPayables: (report) => report.aged('AgedPayables'),
  CustomerBalance: (report) => report.balances('CustomerBalance'),
  VendorBalance: (report) => report.balances('VendorBalance'),
  VendorExpenses: (report) => report.vendorExpenses(),
}

// Reports QuickBooks has and the sim doesn't.
const OTHERS = new Set(
  `AccountList AgedPayableDetail AgedReceivableDetail CashFlow ClassSales CustomerBalanceDetail
   CustomerIncome CustomerSales DepartmentSales FECReport GeneralLedgerFR
   InventoryValuationDetail InventoryValuationSummary ItemSales JournalReport ProfitAndLossDetail
   SalesByProduct TaxSummary TransactionList TransactionListByCustomer TransactionListByVendor
   TransactionListWithSplits TrialBalance TrialBalanceFR VendorBalanceDetail`.split(/\s+/),
)

export function reportNamed(desk: Desk, name: string): Fields {
  const build = Object.hasOwn(REPORTS, name) ? REPORTS[name] : undefined
  if (build !== undefined) return build(new Report(desk, name))
  if (OTHERS.has(name)) throw unsupported(`the report ${name}`)
  throw new Fault(
    '5020',
    'Permission Denied Error',
    'Permission Denied Error : To access this, sign in again or contact an administrator.',
    'ReportName',
  )
}
