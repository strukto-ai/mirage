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

import type { DatabaseSync } from 'node:sqlite'
import { all, arr, first, isObject, obj, select, str } from '../../engine/index.ts'
import type { JsonValue } from '../../engine/index.ts'
import { Fault, outOfRange, unreadable } from './faults.ts'
import { ACCOUNT_TYPES, KINDS, REFERENCES, carried } from './kinds.ts'

export type Fields = Record<string, JsonValue>

export interface Row {
  kind: string
  id: string
  syncToken: number
  createdAt: string
  updatedAt: string
  data: Fields
  seq: number
}

type Stored = Omit<Row, 'data'> & { data: string }

// What one payment settles of one invoice or bill.
export interface Applied {
  payKind: string
  payId: string
  txnKind: string
  txnId: string
  cents: number
}

const USD: Fields = { value: 'USD', name: 'United States Dollar' }
export const DELETED = ' (deleted)'
const DAY_RE = /^\d{4}-\d\d-\d\d$/
const ZONED_RE = /(Z|[+-]\d\d:?\d\d)$/i

// Money is whole cents: a third decimal rounds half away from zero. The digits
// are cut to six first, since 1.005 * 100 is a hair under 100.5.
export function cents(value: JsonValue | undefined, field: string): number {
  const amount = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  // Past this, sums of cents would no longer be whole numbers in a double.
  if (typeof amount !== 'number' || Number.isNaN(amount)) throw unreadable()
  if (Math.abs(amount) >= 1e11) throw outOfRange(field, amount)
  return Math.sign(amount) * Math.round(Number((Math.abs(amount) * 100).toFixed(6)))
}

export function dollars(value: number): number {
  return value === 0 ? 0 : value / 100
}

export function refId(value: JsonValue | undefined): string {
  const id = obj(value).value
  return typeof id === 'number' ? String(id) : str(id)
}

export function grouped<T>(items: readonly T[], keyOf: (one: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const one of items) {
    const group = groups.get(keyOf(one))
    if (group) group.push(one)
    else groups.set(keyOf(one), [one])
  }
  return groups
}

export function linesOf(data: Fields): Fields[] {
  return arr(data.Line).filter(isObject)
}

// What each kind of payment pays.
export const SETTLES: Readonly<Record<string, string>> = {
  Payment: 'Invoice',
  BillPayment: 'Bill',
}

// The transactions a payment's lines settle, one entry each, in line order.
export function settled(row: Row): Applied[] {
  const txnKind = SETTLES[row.kind]
  if (txnKind === undefined) return []
  const found = new Map<string, Applied>()
  for (const line of linesOf(row.data)) {
    const txnId = str(obj(arr(line.LinkedTxn)[0]).TxnId)
    const amount = cents(line.Amount, 'Line.Amount')
    const known = found.get(txnId)
    if (known) known.cents += amount
    else found.set(txnId, { payKind: row.kind, payId: row.id, txnKind, txnId, cents: amount })
  }
  return [...found.values()]
}

// Whether a line sells and costs nothing: a subtotal, or a note, which a sales
// line that names no item is too.
export function isNote(line: Fields): boolean {
  const type = str(line.DetailType)
  if (type === 'SalesItemLineDetail') return refId(obj(line[type]).ItemRef) === ''
  return type === 'SubTotalLineDetail' || type === 'DescriptionOnly'
}

// A line's own amount, and 0 for a note.
export function lineCents(line: Fields): number {
  return isNote(line) ? 0 : cents(line.Amount, 'Line.Amount')
}

export function totalOf(row: Row): number {
  if (row.kind === 'Payment' || row.kind === 'BillPayment')
    return cents(row.data.TotalAmt, 'TotalAmt')
  return linesOf(row.data).reduce((sum, line) => sum + lineCents(line), 0)
}

// Hours of a zone's offset, each asked of Intl once.
const OFFSETS = new Map<string, number>()
const ZONES = new Map<string, Intl.DateTimeFormat>()

function offsetMs(ms: number, zone: string): number {
  const key = `${zone} ${String(Math.floor(ms / 900_000))}`
  const known = OFFSETS.get(key)
  if (known !== undefined) return known
  let format = ZONES.get(zone)
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' })
    ZONES.set(zone, format)
  }
  const name = format.formatToParts(ms).find((part) => part.type === 'timeZoneName')?.value ?? ''
  const [, sign, hours, minutes] = /GMT([+-])(\d\d):(\d\d)/.exec(name) ?? []
  const offset = (Number(hours ?? 0) * 60 + Number(minutes ?? 0)) * 60_000 * (sign === '-' ? -1 : 1)
  OFFSETS.set(key, offset)
  return offset
}

export function stamp(ms: number, zone: string, millis = false): string {
  const offset = offsetMs(ms, zone)
  const local = new Date(ms + offset).toISOString().slice(0, millis ? 23 : 19)
  const minutes = Math.abs(offset) / 60_000
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${local}${offset < 0 ? '-' : '+'}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`
}

export function dayOf(ms: number, zone: string): string {
  return stamp(ms, zone).slice(0, 10)
}

export function isDay(text: string): boolean {
  if (!DAY_RE.test(text)) return false
  const ms = Date.parse(`${text}T00:00:00Z`)
  return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(text)
}

export function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
}

// The instant a time names: one with no zone, or a date alone, is the
// company's own. NaN when it is no time.
export function instant(text: string, zone: string): number {
  if (!DAY_RE.test(text) && ZONED_RE.test(text)) return Date.parse(text)
  const utc = Date.parse(DAY_RE.test(text) ? `${text}T00:00:00Z` : `${text}Z`)
  // Two days inside the last time there is, so that no zone goes past it.
  if (!(Math.abs(utc) < 8.64e15 - 2 * 86_400_000)) return NaN
  return utc - offsetMs(utc - offsetMs(utc, zone), zone)
}

function parsed(row: Stored): Row {
  return { ...row, data: obj(JSON.parse(row.data) as JsonValue) }
}

// One company's records and the balances its ledger adds up to, as they stand
// when each is first asked for. A write makes a new one to read what it wrote.
export class Books {
  private readonly found = new Map<string, Row | null>()
  private readonly lists = new Map<string, Row[]>()
  private readonly children = new Map<string, ReadonlyMap<string, Row[]>>()
  private readonly names = new Map<string, string>()
  private accountSums: Map<string, number> | undefined
  private nameSums: Map<string, number> | undefined
  private links: { of: Map<string, Applied[]>; by: Map<string, Applied[]> } | undefined

  constructor(
    readonly sql: DatabaseSync,
    readonly tenant: string,
    readonly zone: string,
  ) {}

  find(kind: string, id: string): Row | null {
    const key = `${kind} ${id}`
    let row = this.found.get(key)
    if (row === undefined) {
      const where = 'tenant = ? AND kind = ? AND id = ?'
      const stored = first<Stored>(this.sql, 'QuickBooksRecord', where, this.tenant, kind, id)
      row = stored === null ? null : parsed(stored)
      this.found.set(key, row)
    }
    return row
  }

  // Every record of a kind, in the order they were made.
  all(kind: string): Row[] {
    let rows = this.lists.get(kind)
    if (rows === undefined) {
      const where = 'tenant = ? AND kind = ? ORDER BY seq, id'
      rows = select<Stored>(this.sql, 'QuickBooksRecord', where, this.tenant, kind).map(parsed)
      for (const row of rows) this.found.set(`${kind} ${row.id}`, row)
      this.lists.set(kind, rows)
    }
    return rows
  }

  // The entries that sit right under one.
  childrenOf(row: Row): Row[] {
    let under = this.children.get(row.kind)
    if (under === undefined) {
      under = grouped(this.all(row.kind), (child) => refId(child.data.ParentRef))
      this.children.set(row.kind, under)
    }
    return under.get(row.id) ?? []
  }

  // The name a list entry shows: " (deleted)" follows one made inactive.
  ownName(row: Row): string {
    const name = str(row.data[KINDS[row.kind]?.name ?? ''])
    return row.data.Active === false ? name + DELETED : name
  }

  // An entry's name after those of the entries it sits under.
  fullName(row: Row): string {
    const key = `${row.kind} ${row.id}`
    const known = this.names.get(key)
    if (known !== undefined) return known
    const parentId = refId(row.data.ParentRef)
    const parent = parentId === '' ? null : this.find(row.kind, parentId)
    const own = this.ownName(row)
    const full = parent === null ? own : `${this.fullName(parent)}:${own}`
    this.names.set(key, full)
    return full
  }

  // The name of the entry `id`, or undefined where there is none.
  refName(kind: string, id: string): string | undefined {
    const row = this.find(kind, id)
    if (row === null) return undefined
    return kind === 'Item' ? this.ownName(row) : this.fullName(row)
  }

  accountType(id: string): string {
    return str(this.find('Account', id)?.data.AccountType)
  }

  // The first account of a type, or of a subtype where one is named.
  account(type: string, subtype?: string): string {
    const row = this.all('Account').find(
      ({ data }) =>
        data.AccountType === type &&
        data.Active !== false &&
        (subtype === undefined || data.AccountSubType === subtype),
    )
    if (row === undefined)
      throw new Fault(
        '2500',
        'Invalid Reference Id',
        `Invalid Reference Id : the company has no ${subtype ?? type} account`,
        '',
      )
    return row.id
  }

  // What an account holds, debits less credits.
  accountCents(id: string): number {
    this.accountSums ??= new Map(
      all<{ id: string; cents: number }>(
        this.sql,
        'SELECT accountId AS id, SUM(cents) AS cents FROM QuickBooksPosting WHERE tenant = ? GROUP BY accountId',
        this.tenant,
      ).map((row) => [row.id, row.cents]),
    )
    return this.accountSums.get(id) ?? 0
  }

  // What a customer owes, or is owed to a vendor.
  owed(kind: string, id: string): number {
    this.nameSums ??= new Map(
      [
        ['Customer', 'Accounts Receivable', 1] as const,
        ['Vendor', 'Accounts Payable', -1] as const,
      ].flatMap(([name, type, sign]) => {
        const accounts = this.all('Account').filter(({ data }) => data.AccountType === type)
        return all<{ id: string; cents: number }>(
          this.sql,
          `SELECT nameId AS id, SUM(cents) AS cents FROM QuickBooksPosting
           WHERE tenant = ? AND nameKind = ? AND accountId IN (SELECT value FROM json_each(?))
           GROUP BY nameId`,
          this.tenant,
          name,
          JSON.stringify(accounts.map((row) => row.id)),
        ).map((row): [string, number] => [`${name} ${row.id}`, sign * row.cents])
      }),
    )
    return this.nameSums.get(`${kind} ${id}`) ?? 0
  }

  // What payments settle, by what is settled and by the payment.
  linked(): { of: Map<string, Applied[]>; by: Map<string, Applied[]> } {
    if (this.links !== undefined) return this.links
    const rows = all<Applied>(
      this.sql,
      `SELECT payKind, payId, txnKind, txnId, cents FROM QuickBooksApplied AS one
       JOIN QuickBooksRecord AS payer
         ON payer.tenant = one.tenant AND payer.kind = payKind AND payer.id = payId
       WHERE one.tenant = ? ORDER BY payer.seq, one.rowid`,
      this.tenant,
    )
    this.links = {
      of: grouped(rows, (one) => `${one.txnKind} ${one.txnId}`),
      by: grouped(rows, (one) => `${one.payKind} ${one.payId}`),
    }
    return this.links
  }

  // The payments an invoice or bill has had, first to last.
  paymentsOf(kind: string, id: string): Applied[] {
    return this.linked().of.get(`${kind} ${id}`) ?? []
  }

  // What is left: of an invoice or bill, to pay; of a payment, to apply.
  open(row: Row): number {
    const uses = row.kind === 'Payment' || row.kind === 'BillPayment' ? 'by' : 'of'
    const used = this.linked()[uses].get(`${row.kind} ${row.id}`) ?? []
    return used.reduce((left, one) => left - one.cents, totalOf(row))
  }

  // One property as a query compares it, without building the whole entity.
  property(row: Row, path: string): JsonValue {
    if (path === 'Id') return row.id
    if (path === 'MetaData.CreateTime') return instant(row.createdAt, this.zone)
    if (path === 'MetaData.LastUpdatedTime') return instant(row.updatedAt, this.zone)
    const worked = this.worked(row)[path]?.()
    const value = worked ?? row.data[path] ?? null
    if (!isObject(value)) return value
    return path === 'PrimaryEmailAddr' ? (value.Address ?? null) : refId(value)
  }

  // The fields QuickBooks works out itself, each on demand.
  private worked(row: Row): Record<string, () => JsonValue> {
    const { kind, id, data } = row
    const parented = refId(data.ParentRef) !== ''
    const named = {
      Active: () => data.Active !== false,
      FullyQualifiedName: () => this.fullName(row),
    }
    switch (kind) {
      case 'Customer':
        return {
          ...named,
          DisplayName: () => this.ownName(row),
          Balance: () => dollars(this.owed(kind, id)),
          BalanceWithJobs: () => dollars(this.withJobs(row)),
          CurrencyRef: () => USD,
          ...(parented ? { Level: () => this.fullName(row).split(':').length - 1 } : {}),
        }
      case 'Vendor':
        return {
          Active: named.Active,
          DisplayName: () => this.ownName(row),
          Balance: () => dollars(this.owed(kind, id)),
          CurrencyRef: () => USD,
        }
      case 'Item':
        return { ...named, Name: () => this.ownName(row) }
      case 'Term':
        return { Active: named.Active, Name: () => this.ownName(row) }
      case 'Account': {
        const type = str(data.AccountType)
        const holds = carried(type)
        return {
          ...named,
          Name: () => this.ownName(row),
          SubAccount: () => parented,
          Classification: () => ACCOUNT_TYPES[type]?.classification ?? null,
          CurrentBalance: () => (holds ? dollars(this.accountCents(id)) : 0),
          CurrentBalanceWithSubAccounts: () => (holds ? dollars(this.withSubAccounts(row)) : 0),
          CurrencyRef: () => USD,
        }
      }
      case 'Invoice':
      case 'Bill':
        return {
          CurrencyRef: () => USD,
          TotalAmt: () => dollars(totalOf(row)),
          Balance: () => dollars(this.open(row)),
          LinkedTxn: () => {
            const payments = [...this.paymentsOf(kind, id)]
            // An invoice lists its latest payment first, and a bill its first.
            const paidOn = (one: Applied): string =>
              str(this.find(one.payKind, one.payId)?.data.TxnDate)
            if (kind === 'Invoice')
              payments.sort((one, other) => paidOn(other).localeCompare(paidOn(one)))
            return payments.map(({ payKind, payId }) => ({
              TxnId: payId,
              // QuickBooks says so of a payment by card too.
              TxnType: payKind === 'Payment' ? payKind : 'BillPaymentCheck',
            }))
          },
        }
      case 'Payment':
        return {
          CurrencyRef: () => USD,
          TotalAmt: () => dollars(totalOf(row)),
          UnappliedAmt: () => dollars(this.open(row)),
          Line: () => linesOf(data).map((line) => this.paymentLine(line)),
        }
      case 'BillPayment':
      case 'Purchase':
        return { CurrencyRef: () => USD, TotalAmt: () => dollars(totalOf(row)) }
      case 'JournalEntry':
        return { CurrencyRef: () => USD, TotalAmt: () => 0 }
      default:
        return {}
    }
  }

  // A payment's line, which names what it settles a second time in LineEx.
  private paymentLine(line: Fields): Fields {
    const txnId = str(obj(arr(line.LinkedTxn)[0]).TxnId)
    const invoice = this.find('Invoice', txnId)
    if (invoice === null) return line
    const open = this.open(invoice) + cents(line.Amount, 'Line.Amount')
    const pairs: [string, string][] = [
      ['txnId', txnId],
      ['txnOpenBalance', (open / 100).toFixed(2)],
      ['txnReferenceNumber', str(invoice.data.DocNumber)],
    ]
    return {
      ...line,
      LineEx: {
        any: pairs.map(([Name, Value]) => ({
          name: '{http://schema.intuit.com/finance/v3}NameValue',
          declaredType: 'com.intuit.schema.finance.v3.NameValue',
          scope: 'javax.xml.bind.JAXBElement$GlobalScope',
          value: { Name, Value },
          nil: false,
          globalScope: true,
          typeSubstituted: false,
        })),
      },
    }
  }

  private withJobs(row: Row): number {
    return this.childrenOf(row).reduce(
      (sum, child) => sum + this.withJobs(child),
      this.owed(row.kind, row.id),
    )
  }

  private withSubAccounts(row: Row): number {
    return this.childrenOf(row).reduce(
      (sum, child) => sum + this.withSubAccounts(child),
      this.accountCents(row.id),
    )
  }

  // The name an entity shows beside a reference it holds, which isn't on every
  // one, and for a customer is without the names it sits under.
  private shownName(holder: string, key: string, kind: string, id: string): string | undefined {
    if (key === 'ParentRef' && holder !== 'Item') return undefined
    if (key === 'DepositToAccountRef' && holder === 'Payment') return undefined
    if (kind === 'Term' && holder !== 'Invoice' && holder !== 'Vendor') return undefined
    const row = kind === 'Customer' ? this.find(kind, id) : null
    return row === null ? this.refName(kind, id) : this.ownName(row)
  }

  // References by the names their entries have now.
  private named(value: JsonValue, kind: string): JsonValue {
    if (Array.isArray(value)) return value.map((one) => this.named(one, kind))
    if (!isObject(value)) return value
    return Object.fromEntries(
      Object.entries(value).map(([key, one]) => {
        const target = key === 'ParentRef' ? kind : key === 'EntityRef' ? '' : REFERENCES[key]
        if (!isObject(one) || target === undefined) return [key, this.named(one, kind)]
        const type = target === '' ? str(one.type, str(value.Type)) : target
        const name = this.shownName(kind, key, type, refId(one))
        return [key, name === undefined ? one : { ...one, value: refId(one), name }]
      }),
    )
  }

  // The whole entity, as the API answers it.
  entity(row: Row): Fields {
    const out: Fields = {
      ...row.data,
      domain: 'QBO',
      sparse: false,
      Id: row.id,
      SyncToken: String(row.syncToken),
      MetaData: {
        CreateTime: stamp(instant(row.createdAt, this.zone), this.zone),
        LastUpdatedTime: stamp(instant(row.updatedAt, this.zone), this.zone),
      },
    }
    for (const [name, value] of Object.entries(this.worked(row))) {
      const worked = value()
      if (worked === null) Reflect.deleteProperty(out, name)
      else out[name] = worked
    }
    if (row.kind === 'Invoice') {
      out.Line = [
        ...linesOf(row.data).filter((line) => line.DetailType !== 'SubTotalLineDetail'),
        { Amount: out.TotalAmt ?? 0, DetailType: 'SubTotalLineDetail', SubTotalLineDetail: {} },
      ]
      out.TxnTaxDetail ??= { TotalTax: 0 }
    }
    return obj(this.named(out, row.kind))
  }
}
