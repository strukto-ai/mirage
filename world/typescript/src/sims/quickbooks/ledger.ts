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
import { SeedError, arr, create, exec, first, isObject, obj, str } from '../../engine/index.ts'
import type { JsonValue } from '../../engine/index.ts'
import {
  Books,
  SETTLES,
  cents,
  instant,
  isDay,
  isNote,
  lineCents,
  linesOf,
  refId,
  settled,
  totalOf,
} from './books.ts'
import type { Fields, Row } from './books.ts'
import { Fault, badReference, business } from './faults.ts'
import { KINDS, REFERENCES } from './kinds.ts'

// The entities that move money.
export const TRANSACTIONS = [
  'Invoice',
  'Payment',
  'Bill',
  'BillPayment',
  'Purchase',
  'JournalEntry',
] as const

export interface Company {
  realmId: string
  timeZone: string
  lastInvoice: string
}

interface Posting {
  accountId: string
  cents: number
  memo: string
  nameKind?: string
  nameId?: string
}

export function companyOf(sql: DatabaseSync, tenant: string): Company | null {
  return first<Company>(sql, 'QuickBooksCompany', 'tenant = ?', tenant)
}

// Remember an invoice's number, if it is only digits, for the next to follow.
export function numbered(sql: DatabaseSync, tenant: string, row: Row): void {
  const number = str(row.data.DocNumber)
  if (row.kind === 'Invoice' && /^\d+$/.test(number))
    exec(sql, 'UPDATE QuickBooksCompany SET lastInvoice = ? WHERE tenant = ?', number, tenant)
}

function itemAccount(books: Books, detail: Fields, field: string): string {
  const item = books.find('Item', refId(detail.ItemRef))
  const account = refId(item?.data[field])
  if (account === '') throw business(`The item ${refId(detail.ItemRef)} has no ${field}.`)
  return account
}

// Where one line of a sale or an expense goes.
function lineAccount(books: Books, line: Fields): string {
  const type = str(line.DetailType)
  const detail = obj(line[type])
  if (type === 'SalesItemLineDetail')
    return refId(detail.ItemAccountRef) || itemAccount(books, detail, 'IncomeAccountRef')
  if (type === 'ItemBasedExpenseLineDetail') return itemAccount(books, detail, 'ExpenseAccountRef')
  if (type === 'AccountBasedExpenseLineDetail') return refId(detail.AccountRef)
  throw business(`The line type ${type} is not one the books can post.`)
}

// The account a bill payment is paid from: a bank account or a credit card.
export function paidFrom(data: Fields): string {
  return data.PayType === 'CreditCard'
    ? refId(obj(data.CreditCardPayment).CCAccountRef)
    : refId(obj(data.CheckPayment).BankAccountRef)
}

// What a payment pays, by whose or which each thing it settles is, with what it
// leaves unapplied under `own`.
function shares(row: Row, own: string, ofTxn: (id: string) => string): [string, number][] {
  const total = totalOf(row)
  const sums = new Map([[own, total]])
  for (const one of settled(row)) {
    const key = ofTxn(one.txnId) || own
    sums.set(own, (sums.get(own) ?? 0) - one.cents)
    sums.set(key, (sums.get(key) ?? 0) + one.cents)
  }
  return [...sums].filter(([, amount]) => amount !== 0 || total === 0)
}

// A transaction as debits and credits, its own account first, which alone has
// its note.
function postingsOf(books: Books, row: Row): Posting[] {
  const { data, kind } = row
  const total = totalOf(row)
  const memo = str(data.PrivateNote)
  const lines = (sign: number): Posting[] =>
    linesOf(data)
      .filter((line) => !isNote(line))
      .map((line) => ({
        accountId: lineAccount(books, line),
        cents: sign * lineCents(line),
        memo: str(line.Description),
      }))
  const named = (nameKind: string, ref: string, postings: Posting[]): Posting[] =>
    postings.map((one) => ({ ...one, nameKind, nameId: ref }))
  switch (kind) {
    case 'Invoice': {
      const receivable = books.account('Accounts Receivable')
      return named('Customer', refId(data.CustomerRef), [
        { accountId: receivable, cents: total, memo },
        ...lines(-1),
      ])
    }
    case 'Payment': {
      const receivable = books.account('Accounts Receivable')
      const into = refId(data.DepositToAccountRef) || undeposited(books)
      const payer = refId(data.CustomerRef)
      // Each customer is credited for its own invoices, and the payer for the rest.
      const credits = shares(row, payer, (id) => refId(books.find('Invoice', id)?.data.CustomerRef))
      return [
        ...named('Customer', payer, [{ accountId: into, cents: total, memo }]),
        ...credits.flatMap(([owner, amount]) =>
          named('Customer', owner, [{ accountId: receivable, cents: -amount, memo: '' }]),
        ),
      ]
    }
    case 'Bill': {
      const payable = refId(data.APAccountRef) || books.account('Accounts Payable')
      return named('Vendor', refId(data.VendorRef), [
        { accountId: payable, cents: -total, memo },
        ...lines(1),
      ])
    }
    case 'BillPayment': {
      const usual = books.account('Accounts Payable')
      const own = refId(data.APAccountRef) || usual
      // Each bill is paid out of the payables account it went to.
      const payables = shares(
        row,
        own,
        (id) => refId(books.find('Bill', id)?.data.APAccountRef) || usual,
      )
      return named('Vendor', refId(data.VendorRef), [
        { accountId: paidFrom(data), cents: -total, memo },
        ...payables.map(([accountId, amount]) => ({ accountId, cents: amount, memo: '' })),
      ])
    }
    case 'Purchase': {
      const sign = data.Credit === true ? -1 : 1
      return named(str(obj(data.EntityRef).type), refId(data.EntityRef), [
        { accountId: refId(data.AccountRef), cents: -sign * total, memo },
        ...lines(sign),
      ])
    }
    default:
      return linesOf(data).map((line) => {
        const detail = obj(line.JournalEntryLineDetail)
        const entity = obj(detail.Entity)
        return {
          accountId: refId(detail.AccountRef),
          cents: (detail.PostingType === 'Debit' ? 1 : -1) * cents(line.Amount, 'Line.Amount'),
          memo: str(line.Description),
          nameKind: str(entity.Type),
          nameId: refId(entity.EntityRef),
        }
      })
  }
}

export function undeposited(books: Books): string {
  return books.account('Other Current Asset', 'UndepositedFunds')
}

export function unpost(sql: DatabaseSync, tenant: string, kind: string, id: string): void {
  const key = [tenant, kind, id] as const
  exec(sql, 'DELETE FROM QuickBooksPosting WHERE tenant = ? AND txnKind = ? AND txnId = ?', ...key)
  exec(sql, 'DELETE FROM QuickBooksApplied WHERE tenant = ? AND payKind = ? AND payId = ?', ...key)
}

// Whose name an amount that is owed is under.
const OWNERS: Readonly<Record<string, string>> = {
  'Accounts Receivable': 'Customer',
  'Accounts Payable': 'Vendor',
}

// Put a transaction in the ledger, in place of what it had there.
export function post(books: Books, row: Row): void {
  const { sql, tenant } = books
  const postings = postingsOf(books, row)
  if (postings.reduce((sum, one) => sum + one.cents, 0) !== 0)
    throw business('Debits and credits are not equal.')
  unpost(sql, tenant, row.kind, row.id)
  const date = str(row.data.TxnDate)
  for (const [line, one] of postings.entries()) {
    if (books.find('Account', one.accountId) === null) throw badReference('AccountRef')
    const type = books.accountType(one.accountId)
    const owner = OWNERS[type]
    if (owner !== undefined && line > 0 && (row.kind === 'Invoice' || row.kind === 'Bill'))
      throw business(
        type === 'Accounts Payable'
          ? `You can't use an ${type} account on the detail portion of a ${row.kind}.`
          : `You can't use an ${type} account on a ${row.kind}.`,
      )
    const nameKind = one.nameId ? (one.nameKind ?? '') : ''
    if (owner !== undefined && nameKind !== owner)
      throw business(`An amount in an account of type ${type} needs a ${owner}.`)
    if (nameKind !== '' && books.find(nameKind, one.nameId ?? '') === null)
      throw badReference(`${nameKind}Ref`)
    create(sql, 'QuickBooksPosting', {
      tenant,
      txnKind: row.kind,
      txnId: row.id,
      line,
      date,
      accountId: one.accountId,
      cents: one.cents,
      nameKind,
      nameId: nameKind === '' ? '' : (one.nameId ?? ''),
      memo: one.memo,
    })
  }
  for (const one of settled(row)) {
    if (books.find(one.txnKind, one.txnId) === null) throw notThere(one.txnKind, one.txnId)
    create(sql, 'QuickBooksApplied', { tenant, ...one })
  }
}

function notThere(kind: string, id: string): Fault {
  return business(
    `The entity ${kind} ${id} that you are trying to link does not exist. ${kind} ${id}`,
  )
}

// Refuse a seeded record that names one the seed doesn't hold.
function checkReferences(books: Books, { kind, id, data }: Row): void {
  const walk = (value: JsonValue): void => {
    if (Array.isArray(value)) value.forEach(walk)
    if (!isObject(value)) return
    for (const [key, one] of Object.entries(value)) {
      const to = key === 'ParentRef' ? kind : REFERENCES[key]
      const other = refId(one)
      if (to === undefined) walk(one)
      else if (other !== '' && books.find(to, other) === null)
        throw new SeedError(`${kind} ${id} has a ${key} of ${other}, which is no ${to}`)
    }
  }
  walk(data)
}

// Build the ledger of a company whose records were just seeded. A record the
// books can't hold is the seed's mistake, and is named.
export function buildLedger(sql: DatabaseSync, tenant: string): void {
  exec(sql, 'DELETE FROM QuickBooksPosting WHERE tenant = ?', tenant)
  exec(sql, 'DELETE FROM QuickBooksApplied WHERE tenant = ?', tenant)
  const company = companyOf(sql, tenant)
  const zone = company?.timeZone ?? 'UTC'
  const books = new Books(sql, tenant, zone)
  if (company?.lastInvoice === '')
    for (const row of books.all('Invoice')) numbered(sql, tenant, row)
  for (const kind of ['Customer', 'Item', 'Account'])
    for (const row of books.all(kind)) {
      const above = new Set<string>()
      for (let at = row.id; at !== ''; at = refId(books.find(kind, at)?.data.ParentRef)) {
        if (above.has(at)) throw new SeedError(`${kind} ${row.id} is under itself`)
        above.add(at)
      }
    }
  for (const kind of Object.keys(KINDS))
    for (const row of books.all(kind)) checkReferences(books, row)
  for (const kind of TRANSACTIONS)
    for (const row of books.all(kind)) {
      const where = `${kind} ${row.id}`
      if (!isDay(str(row.data.TxnDate))) throw new SeedError(`${where} needs a TxnDate`)
      if (Number.isNaN(instant(row.updatedAt, zone)))
        throw new SeedError(`${where} has an updatedAt that is no time`)
      try {
        for (const line of SETTLES[kind] === undefined ? [] : linesOf(row.data)) {
          if (cents(line.Amount, 'Line.Amount') < 0)
            throw new SeedError(`${where} pays less than 0`)
          const types = arr(line.LinkedTxn).map((one) => obj(one).TxnType)
          if (types.join() !== SETTLES[kind])
            throw new SeedError(`${where} needs one ${SETTLES[kind]} on each line`)
        }
        post(books, row)
      } catch (err: unknown) {
        if (err instanceof Fault) throw new SeedError(`${where}: ${err.message}`)
        throw err
      }
    }
  for (const kind of ['Invoice', 'Bill', 'Payment', 'BillPayment'])
    for (const row of books.all(kind))
      if (books.open(row) < 0)
        throw new SeedError(`${kind} ${row.id} has payments of more than it comes to`)
}
