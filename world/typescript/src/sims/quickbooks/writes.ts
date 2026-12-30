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

import { isDeepStrictEqual } from 'node:util'
import { all, arr, exec, insert, isObject, obj, one, remove, str } from '../../engine/index.ts'
import type { Ctx, JsonValue } from '../../engine/index.ts'
import {
  Books,
  DELETED,
  SETTLES,
  addDays,
  cents,
  dayOf,
  dollars,
  isDay,
  isNote,
  lineCents,
  linesOf,
  refId,
  settled,
  totalOf,
} from './books.ts'
import type { Fields, Row } from './books.ts'
import {
  Fault,
  badProperty,
  badReference,
  business,
  duplicateName,
  inactiveReference,
  invalidNumber,
  missing,
  noElement,
  notFound,
  outOfRange,
  restore,
  stale,
  tooLong,
  unreadable,
  unsupported,
  wrongAccount,
} from './faults.ts'
import {
  ACCOUNT_SUBTYPES,
  CHOICES,
  KINDS,
  LINE_FIELDS,
  LINKABLE,
  REFERENCES,
  carried,
  shapeOf,
} from './kinds.ts'
import type { Kind } from './kinds.ts'
import { TRANSACTIONS, numbered, paidFrom, post, undeposited, unpost } from './ledger.ts'
import type { Company } from './ledger.ts'

// One request's write: the instant it happens at, and the books as they stand
// after what it has written so far.
export class Desk {
  books: Books
  readonly today: string
  readonly now: string

  constructor(
    readonly ctx: Ctx,
    readonly company: Company,
    readonly ms: number,
  ) {
    this.books = this.reread()
    this.today = dayOf(ms, company.timeZone)
    this.now = new Date(ms).toISOString()
  }

  reread(): Books {
    this.books = new Books(this.ctx.sql, this.ctx.tenant, this.company.timeZone)
    return this.books
  }
}

const PARTY: Readonly<Record<string, [field: string, kind: string]>> = {
  Invoice: ['CustomerRef', 'Customer'],
  Payment: ['CustomerRef', 'Customer'],
  Bill: ['VendorRef', 'Vendor'],
  BillPayment: ['VendorRef', 'Vendor'],
}

function kindOf(kind: string): Kind & { ids: string } {
  const found = KINDS[kind]
  if (found?.ids === undefined) throw unsupported(`writing a ${kind}`)
  return { ...found, ids: found.ids }
}

// A value as the field holds it, or a refusal: text for a number that is one,
// and so on, all the way down. Below the top, a field of no known shape is
// kept as it was sent.
function shaped(
  field: string,
  value: JsonValue,
  shape: ReturnType<typeof shapeOf> = shapeOf(field),
): JsonValue {
  if (value === null || shape === undefined) return value
  const whole = (one: JsonValue): JsonValue => {
    if (!isObject(one)) throw unreadable()
    const known = (key: string): boolean => LINE_FIELDS.has(key) || key.endsWith('Detail')
    if (field === 'Line' && !Object.keys(one).every(known)) throw unreadable()
    // LineEx says again what a payment's line links, and only QuickBooks writes it.
    const own = Object.entries(one).filter(([key, held]) => key !== 'LineEx' && held !== null)
    return Object.fromEntries(own.map(([key, held]) => [key, shaped(key, held)]))
  }
  if (shape === 'object') return whole(value)
  if (shape === 'list' && Array.isArray(value)) return value.map(whole)
  if (shape === 'list' || typeof value === 'object') throw unreadable()
  if (shape === 'number') {
    cents(value, field === 'Amount' ? 'Line.Amount' : field)
    return Number(value)
  }
  if (shape === 'text') {
    if (field !== 'Type' && CHOICES[field]?.has(String(value)) === false) throw unreadable()
    return String(value)
  }
  if (!/^(true|false)$/i.test(String(value))) throw unreadable()
  return String(value).toLowerCase() === 'true'
}

const DATE_RE = /^(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))(?:T\S*)?$/

// The day a text names. One that has not the form of a date counts as not
// sent, and a day its month doesn't have is refused.
function dated(text: string): string | undefined {
  const day = DATE_RE.exec(text)?.[1]
  if (day !== undefined && !isDay(day)) throw unreadable()
  return day
}

const EMAIL_RE = /^[^\s@,]+@[^\s@,]+(\s*,\s*[^\s@,]+@[^\s@,]+)*$/

function mailable(kind: string, field: string, value: JsonValue): void {
  const address = str(obj(value).Address).trim()
  if (address === '' || EMAIL_RE.test(address)) return
  const detail = 'Email Address does not conform to the syntax rules of RFC 822'
  if (kind === 'Vendor') throw new Fault('2210', 'InvalidEmailAddressFormat', detail, '')
  throw new Fault(
    '2210',
    'Invalid Email Address format',
    `${detail}. Supplied value:${address}`,
    field,
  )
}

// What the caller sent that it may set. A field the API doesn't have is
// refused, but for a vendor or an account, which pass over it as over one
// QuickBooks works out; null or no text clears a field. What the record already
// `holds` passes, even if it couldn't be sent new.
function accepted(kind: string, body: Fields, holds: Fields = {}): Fields {
  const { fields, ignored, limits } = kindOf(kind)
  const out: Fields = {}
  for (const [name, value] of Object.entries(body)) {
    if (ignored.has(name)) continue
    if (!fields.has(name)) {
      if (kind === 'Vendor' || kind === 'Account' || name in holds) continue
      throw unreadable()
    }
    const held = value === '' ? null : shaped(name, value, shapeOf(name) ?? 'text')
    if (!isDeepStrictEqual(held, holds[name])) {
      const limit = limits[name]
      if (limit !== undefined && str(held).length > limit)
        throw tooLong(kind, name, limit, str(held).length)
      if (name === 'PrimaryEmailAddr' || name === 'BillEmail') mailable(kind, name, held)
    }
    const day = name.endsWith('Date') && held !== null ? dated(str(held)) : held
    if (day !== undefined) out[name] = day
  }
  return out
}

// A reference `at` a field of a `kind` to an entry of the list `to` that is
// not there, in the words each list has for it.
function notThere(kind: string, to: string, at: string, id: string): Fault {
  if (kind === 'Account') return badProperty()
  if (to === 'Term') return notFound()
  if (to === 'Item') return badReference(at)
  return noElement(to === 'Account' ? 'Accounts' : 'Names', id)
}

function inactive(kind: string, to: string, name: string): Fault {
  if (to === 'Customer' && PARTY[kind] !== undefined)
    return new Fault(
      '6250',
      'Invalid Customer',
      'The customer you have specified has been deleted. You cannot create or edit a transaction with a deleted customer.',
      '',
    )
  if (to === 'Item') return restore('Product/Service', name)
  if (kind === 'Item' && to === 'Account')
    return business(
      'The account associated with this product or service has been deleted. Please undelete first or pick another one.',
    )
  return inactiveReference()
}

// References by id alone, since the name shown is the entry's name at the time
// it is read. One the record didn't hold before must exist and be active.
function referenced(books: Books, kind: string, data: Fields, before: Row | null): Fields {
  const held = new Set<string>()
  const target = (key: string): string | undefined => (key === 'ParentRef' ? kind : REFERENCES[key])
  const collect = (value: JsonValue): void => {
    if (Array.isArray(value)) value.forEach(collect)
    if (!isObject(value)) return
    for (const [key, one] of Object.entries(value)) {
      const to = target(key)
      if (to === undefined) collect(one)
      else held.add(`${to} ${refId(one)}`)
    }
  }
  if (before) collect(before.data)
  const walk = (value: JsonValue, path: string): JsonValue => {
    if (Array.isArray(value)) return value.map((one) => walk(one, path))
    if (!isObject(value)) return value
    const out: Fields = {}
    for (const [key, one] of Object.entries(value)) {
      if (one === null) continue
      const at = path === '' ? key : `${path}.${key}`
      const to = target(key)
      if (to === undefined) {
        out[key] = walk(one, at)
        continue
      }
      const id = refId(one)
      if (id === '' && isObject(one)) continue
      const found = books.find(to, id)
      // A seed may use words for ids.
      if (found === null && !/^-?\d+$/.test(id)) throw invalidNumber(`${at}.value`, id)
      if (found === null) throw notThere(kind, to, at, id)
      if (found.data.Active === false && !held.has(`${to} ${id}`))
        throw inactive(kind, to, books.ownName(found))
      out[key] = { value: id }
    }
    return out
  }
  return obj(walk(data, ''))
}

function required(data: Fields, ...names: string[]): void {
  for (const name of names) if (data[name] === undefined || data[name] === '') throw missing(name)
}

function accountIs(books: Books, id: string, ...types: string[]): void {
  if (!types.includes(books.accountType(id))) throw wrongAccount()
}

const PARTS = ['Title', 'GivenName', 'MiddleName', 'FamilyName', 'Suffix']

function unnamed(kind: string): Fault {
  switch (kind) {
    case 'Customer':
      return new Fault(
        '6080',
        'No name provided',
        'Title, GivenName, MiddleName, FamilyName, DisplayName, Suffix - one of these must be non-empty.',
        'Title, GivenName, MiddleName, FamilyName, Suffix, DisplayName',
      )
    case 'Vendor':
      return badProperty(
        "Field 'displayName' has coerced Null value for NonNull type 'String!' : DisplayName",
        'DisplayName',
      )
    case 'Account':
      return badProperty('value must not be null : Name', 'Name')
    default:
      return missing('Name')
  }
}

function misnamed(kind: string, name: string, before: Row | null): Fault {
  switch (kind) {
    case 'Customer':
      return new Fault(
        '2040',
        'Invalid String. The String may contain unsupported or illegal chars',
        `Element contains invalid characters. ${name}`,
        'DisplayName',
      )
    case 'Vendor':
      return badProperty(
        "Field 'DisplayName' must not contain ':' TAB or newline characters : DisplayName",
        'DisplayName',
      )
    case 'Account':
      return new Fault(
        '2180',
        'Invalid Enumeration',
        'Names must have at least one character, must be on one line, and cannot include colons or tabbing.',
        'Name',
      )
    default:
      // QuickBooks files a new "a:b" as b under a category a.
      if (before === null && !/[\t\n]/.test(name)) return unsupported('an item under a category')
      return business(
        "Not a valid product or service name.  Names must have at least one character and cannot include tabs, newlines or ':'.",
      )
  }
}

function nameTaken(kind: string, by: Row, before: Row | null): Fault {
  const said = 'The name supplied already exists.'
  switch (kind) {
    case 'Customer':
      return duplicateName(`${said} : null`)
    case 'Vendor':
      return duplicateName(
        'Validation failed',
        '',
        before ? 'Duplicate Name Exists Error: The name supplied already exists' : undefined,
      )
    case 'Account':
      if (before) return badProperty()
      return duplicateName(
        `${said} : An account already has the same display name. Display Name must be unique. Please provide a different display name.`,
        'Name',
      )
    default:
      if (before === null) return duplicateName(`${said} : Id=${by.id}`)
      return duplicateName(
        `${said} : Another product or service is already using this name.  Please use a different name.`,
        '',
      )
  }
}

// A list entry's name: whole, its own, and taken by no other active entry
// under the same one.
function named(books: Books, kind: string, data: Fields, before: Row | null): Fields {
  const field = KINDS[kind]?.name ?? 'Name'
  const person = field === 'DisplayName'
  let name = str(data[field]).trim()
  if (data.Active === false || before?.data.Active === false)
    while (name.endsWith(DELETED)) name = name.slice(0, -DELETED.length)
  const parts = PARTS.map((part) => str(data[part]).trim())
    .filter((part) => part !== '')
    .join(' ')
  if (person) name ||= parts
  if (name === '') throw unnamed(kind)
  if (/[:\t\n]/.test(name)) throw misnamed(kind, name, before)
  const parent = refId(data.ParentRef)
  for (let at = parent; at !== ''; at = refId(books.find(kind, at)?.data.ParentRef))
    if (at === before?.id)
      throw new Fault(
        '900',
        'Parent Cannot Be Child',
        'Parent Cannot Be Child : This item cant be a sub-item of itself.',
        '',
      )
  const among = person ? [...books.all('Customer'), ...books.all('Vendor')] : books.all(kind)
  const holder = (wanted: string): Row | undefined =>
    among.find(
      (row) =>
        row.data.Active !== false &&
        !(row.kind === kind && row.id === before?.id) &&
        refId(row.data.ParentRef) === parent &&
        str(row.data[KINDS[row.kind]?.name ?? '']).toLowerCase() === wanted.toLowerCase(),
    )
  if (data.Active !== false) {
    const by = holder(name)
    if (by && before?.data.Active !== false) throw nameTaken(kind, by, before)
    // One made active again gives way to who took its name.
    if (by) {
      let count = 1
      while (holder(`${name}-${String(count)}`)) count += 1
      name = `${name}-${String(count)}`
    }
  }
  const check = person
    ? { PrintOnCheckName: (parts || name).slice(0, KINDS[kind]?.limits.PrintOnCheckName) }
    : {}
  return { Active: true, ...check, ...data, [field]: name }
}

// Whether a change makes an entry inactive.
function retiring(data: Fields, before: Row): boolean {
  return before.data.Active !== false && data.Active === false
}

function inDebt(detail: string): Fault {
  return new Fault(
    '6220',
    'Delete List Has Balance Error',
    `The entity you are trying to delete has an open balance${detail}`,
    '',
  )
}

function customer(books: Books, data: Fields, before: Row | null): Fields {
  const parent = refId(data.ParentRef)
  const job = data.Job === true
  if (job !== (parent !== '') && !(before && refId(before.data.ParentRef) === parent && !job))
    throw new Fault(
      '6150',
      'ParentRef Required Error',
      'ParentRef is either required or not if Job is true or false.',
      job ? 'ParentRef' : 'Job',
    )
  if (before && retiring(data, before)) {
    if (books.childrenOf(before).some((child) => child.data.Active !== false))
      throw new Fault(
        '800',
        'Cannot Delete Object',
        "Cannot Delete Object : You can't make this customer inactive because it has sub customers.",
        '',
      )
    if (books.owed('Customer', before.id) !== 0)
      throw inDebt(". : This customer can't be deleted because it has a non-zero balance.")
  }
  return {
    Taxable: true,
    BillWithParent: false,
    PreferredDeliveryMethod: 'Print',
    Job: false,
    ...named(books, 'Customer', data, before),
  }
}

function vendor(books: Books, data: Fields, before: Row | null): Fields {
  if (before && retiring(data, before) && books.owed('Vendor', before.id) !== 0) throw inDebt('')
  return { Vendor1099: false, BillRate: 0, CostRate: 0, ...named(books, 'Vendor', data, before) }
}

function item(books: Books, data: Fields, before: Row | null): Fields {
  const type = str(data.Type)
  if (type === '')
    throw new Fault(
      '9032',
      'ItemType required in Minor Version requests',
      'Type field is required for Item CREATE/UPDATE requests for Minor Version 75 or above.',
      'Type',
    )
  if (CHOICES.Type?.has(type) !== true) throw unreadable()
  if (type !== 'Service' && type !== 'NonInventory') throw unsupported(`an item of type ${type}`)
  if (data.TrackQtyOnHand === true) throw unsupported('tracking an item in stock')
  required(data, 'Name')
  const accounts = ['IncomeAccountRef', 'ExpenseAccountRef'].map((field) => refId(data[field]))
  if (accounts.every((id) => id === ''))
    throw new Fault(
      '2020',
      'Required param missing, need to supply the required value for the API',
      'Required parameter ExpenseAccountRef or IncomeAccountRef is missing in the request',
    )
  if (accounts.some((id) => /^Accounts /.test(books.accountType(id))))
    throw wrongAccount(
      "You can't associate a product or service with accounts of certain types (such as Accounts Receivable and Accounts Payable). If the product or service is something you sell, use an income account. If the the product or service is something you buy, use an expense account.",
    )
  const parent = refId(data.ParentRef)
  if (parent !== '' && books.find('Item', parent)?.data.Type !== 'Category')
    throw new Fault(
      '700',
      'Parent Reference Invalid',
      'Parent Reference Invalid : Select a category.',
      '',
    )
  const out: Fields = {
    TrackQtyOnHand: false,
    Taxable: false,
    DeferredRevenue: false,
    UnitPrice: 0,
    PurchaseCost: 0,
    ...data,
  }
  for (const price of ['UnitPrice', 'PurchaseCost'])
    out[price] = Number(Number(out[price]).toFixed(7))
  return named(books, 'Item', out, before)
}

const UNDEPOSITED = 'UndepositedFunds'
// The accounts sales, bills and payments go to without being named.
const POSTED_TO = /^Accounts (Receivable|Payable) | UndepositedFunds$/

// An account's type and detail type, either of which may be left to the other.
function typed(books: Books, data: Fields): [type: string, subType: string] {
  const [said, sub] = [str(data.AccountType), str(data.AccountSubType)]
  const own = ACCOUNT_SUBTYPES[said]
  const [type] = Object.entries(ACCOUNT_SUBTYPES).find(([, subs]) => subs.has(sub)) ?? ['']
  const mistyped = (title: string, detail: string): Fault =>
    new Fault('2170', title, detail, 'AccountSubType')
  if ((said !== '' && own === undefined) || (sub !== '' && type === '') || said + sub === '')
    throw mistyped(
      'Invalid Account.AccountType && Account.SubType',
      'Either an Account.AccountType or an Account.AccountSubType must be specified.',
    )
  if (own === undefined) return [type, sub]
  if (sub !== '' && !own.has(sub))
    throw mistyped(
      'Invalid Enumeration',
      'Invalid Enumeration : Invalid Account.AccountType && Account.SubType',
    )
  if (sub === '' && said === 'Fixed Asset')
    throw new Fault(
      '6000',
      'A business validation error has occurred while processing your request',
      'Business Validation Error: Invalid input field, unable to parse - please check the input and try again.',
    )
  const chosen = sub || str([...own][0])
  const once = 'OpeningBalanceEquity'
  if (chosen === once && books.all('Account').some((row) => row.data.AccountSubType === once))
    throw business('There can be only one account of this detail type.', 'AccountSubType')
  return [said, chosen]
}

function account(books: Books, data: Fields, before: Row | null): Fields {
  if (str(data.Name).trim() === '') throw unnamed('Account')
  const held = before?.data
  // The type an account was made with stays, whatever is sent.
  if (held?.AccountType !== undefined) data.AccountType = held.AccountType
  if (held?.AccountSubType !== undefined) data.AccountSubType ??= held.AccountSubType
  if (held?.AccountSubType === UNDEPOSITED && data.AccountSubType !== UNDEPOSITED)
    throw unsupported("changing the Undeposited Funds account's detail type")
  if (!before || data.AccountSubType !== held?.AccountSubType)
    [data.AccountType, data.AccountSubType] = typed(books, data)
  const type = str(data.AccountType)
  if (before && retiring(data, before)) {
    if (POSTED_TO.test(`${type} ${str(data.AccountSubType)}`))
      throw unsupported('making an account QuickBooks posts to by itself inactive')
    // QuickBooks writes an entry of its own to empty the account.
    if (carried(type) && books.accountCents(before.id) !== 0)
      throw unsupported('making an account that holds money inactive')
  }
  const parent = refId(data.ParentRef)
  if (parent !== '' && books.accountType(parent) !== type)
    throw business(
      'For subaccounts, you must select the same account type as their parent.',
      'ParentRef.value',
    )
  return named(books, 'Account', data, before)
}

// What every transaction shares. The books hold no sales tax, so a caller
// that asks for it is refused rather than given wrong totals.
function transaction(desk: Desk, data: Fields): Fields {
  // A company of one currency takes no notice of another.
  const { CurrencyRef: _currency, ExchangeRate, TxnTaxDetail, Deposit, ...rest } = data
  if (ExchangeRate !== undefined && Number(ExchangeRate) !== 1)
    throw unsupported('an exchange rate')
  const tax = obj(TxnTaxDetail)
  if (Number(tax.TotalTax ?? 0) !== 0 || arr(tax.TaxLine).length > 0) throw unsupported('sales tax')
  if (Number(Deposit ?? 0) !== 0) throw unsupported('a deposit on an invoice')
  return { ...rest, TxnDate: rest.TxnDate ?? desk.today }
}

const LINE_TYPES: Readonly<Record<string, readonly string[]>> = {
  Invoice: ['SalesItemLineDetail', 'DescriptionOnly'],
  Bill: ['AccountBasedExpenseLineDetail', 'ItemBasedExpenseLineDetail'],
}

function lined(data: Fields): void {
  if (linesOf(data).every((line) => line.DetailType === 'SubTotalLineDetail')) throw missing('Line')
}

// A sale's or an expense's lines. A line keeps the id it had, and any other is
// given the next one.
function detailed(books: Books, kind: string, data: Fields, before: Row | null): Fields[] {
  const sent = linesOf(data).filter((line) => line.DetailType !== 'SubTotalLineDetail')
  const held = before ? linesOf(before.data) : []
  const had = new Set(held.map((line) => str(line.Id)))
  const taxOf = (line: Fields): string => refId(obj(line[str(line.DetailType)]).TaxCodeRef) || 'NON'
  const taxes = new Set(['NON', ...held.map(taxOf)])
  let last = Math.max(0, ...[...had].map(Number).filter(Number.isSafeInteger))
  return sent.map((line, index) => {
    const type = str(line.DetailType)
    if (type === '') throw missing('Line.DetailType')
    if (kind === 'Bill' && type === 'SalesItemLineDetail') throw missing('Line.DetailType')
    if (LINE_TYPES[kind]?.includes(type) !== true) throw unsupported(`a ${type} line on a ${kind}`)
    const detail: Fields = { ...obj(line[type]) }
    if (!taxes.has(taxOf(line))) throw unsupported('sales tax')
    // A sale of an amount that names no item is of the first the company sells.
    if (
      type === 'SalesItemLineDetail' &&
      refId(detail.ItemRef) === '' &&
      line.Amount !== undefined
    ) {
      const first = books
        .all('Item')
        .find(
          ({ data: { Active, IncomeAccountRef } }) =>
            Active !== false && refId(IncomeAccountRef) !== '',
        )
      if (first) detail.ItemRef = { value: first.id }
    }
    const itemId = refId(detail.ItemRef)
    const note = isNote({ ...line, [type]: detail })
    if (type === 'AccountBasedExpenseLineDetail' && refId(detail.AccountRef) === '')
      throw missing(`Line.${type}`)
    if (type === 'ItemBasedExpenseLineDetail' && itemId === '') throw missing(`Line.${type}`)
    if (!note && line.Amount === undefined) throw missing('Line.Amount')
    const amount = line.Amount === undefined ? undefined : cents(line.Amount, 'Line.Amount')
    if (
      type === 'SalesItemLineDetail' &&
      !note &&
      detail.UnitPrice !== undefined &&
      detail.Qty !== undefined
    ) {
      const product = Number(detail.UnitPrice) * Number(detail.Qty)
      if (cents(product, 'Line.UnitPrice') !== amount)
        throw new Fault(
          '6070',
          'Amount calculation incorrect in the request.',
          `Amount is not equal to UnitPrice * Qty. Supplied value:${String(line.Amount)}`,
          'Line.Amount',
        )
    }
    if (type === 'SalesItemLineDetail' && !note)
      detail.ItemAccountRef = books.find('Item', itemId)?.data.IncomeAccountRef ?? null
    if (kind === 'Bill') detail.BillableStatus ??= 'NotBillable'
    detail.TaxCodeRef ??= { value: 'NON' }
    const Id = had.delete(str(line.Id)) ? str(line.Id) : String(++last)
    const { Amount: _amount, ...said } = line
    return {
      ...said,
      Id,
      LineNum: index + 1,
      ...(note || amount === undefined ? {} : { Amount: dollars(amount) }),
      ...(kind === 'Bill' ? { LinkedTxn: line.LinkedTxn ?? [] } : {}),
      ...(type === 'DescriptionOnly' ? { DescriptionLineDetail: {} } : { [type]: detail }),
    }
  })
}

// When a transaction dated `from` falls due under a term.
function dueUnder(books: Books, term: string, from: string): string {
  const data = books.find('Term', term)?.data
  if (data === undefined) return from
  if (data.DueDays === undefined)
    throw unsupported('a due date from a term with a day of the month')
  return addDays(from, Number(data.DueDays))
}

// The number after the last one given that is only digits.
function nextDocNumber({ books, company }: Desk): string {
  const used = new Set(books.all('Invoice').map((row) => str(row.data.DocNumber)))
  let next = company.lastInvoice || '1000'
  do {
    next = String(BigInt(next) + 1n).padStart(next.length, '0')
  } while (used.has(next))
  return next
}

// A number in use is refused where the company asks to be warned of one.
function unusedDocNumber(desk: Desk, kind: string, data: Fields, before: Row | null): void {
  const number = str(data.DocNumber)
  if (number === '' || number === before?.data.DocNumber) return
  const { SalesFormsPrefs, OtherPrefs } = desk.books.all('Preferences')[0]?.data ?? {}
  const warned =
    kind === 'Invoice'
      ? obj(SalesFormsPrefs).CustomTxnNumbers === true
      : arr(obj(OtherPrefs).NameValue)
          .map(obj)
          .some(({ Name, Value }) => Name === 'WarnDuplicateBillNumber' && Value === 'true')
  if (!warned) return
  if (/allowduplicatedocnum/i.test(desk.ctx.query.getAll('include').join())) return
  const other = desk.books.all(kind).find((row) => row.data.DocNumber === number)
  if (other)
    throw new Fault(
      '6140',
      'Duplicate Document Number Error',
      `Duplicate Document Number Error : You must specify a different number. This number has already been used. DocNumber=${number} is assigned to TxnType=${kind} with TxnId=${other.id}`,
      '',
    )
}

function preferences(books: Books): Fields {
  return obj(books.all('Preferences')[0]?.data.SalesFormsPrefs)
}

function notNegative(cents: number): void {
  if (cents < 0) throw business('Enter a transaction amount that is 0 or greater.')
}

function invoice(desk: Desk, sent: Fields, before: Row | null): Fields {
  const { books } = desk
  lined(sent)
  if (sent.CustomerRef === undefined)
    throw new Fault(
      '6560',
      'CustomerRef is required',
      'CustomerRef is missing in the request',
      'Invoice',
    )
  const data = transaction(desk, sent)
  data.Line = detailed(books, 'Invoice', data, before)
  notNegative(linesOf(data).reduce((sum, line) => sum + lineCents(line), 0))
  const buyer = books.find('Customer', refId(data.CustomerRef))?.data ?? {}
  if (buyer.SalesTermRef !== undefined) data.SalesTermRef ??= buyer.SalesTermRef
  const term = refId(data.SalesTermRef) || refId(preferences(books).DefaultTerms)
  data.DueDate ??= dueUnder(books, term, str(data.TxnDate))
  for (const address of ['BillAddr', 'ShipAddr'])
    if (buyer[address] !== undefined) data[address] ??= buyer[address]
  if (preferences(books).CustomTxnNumbers !== true)
    data.DocNumber ??= before?.data.DocNumber ?? nextDocNumber(desk)
  unusedDocNumber(desk, 'Invoice', data, before)
  return {
    AllowIPNPayment: false,
    AllowOnlinePayment: true,
    AllowOnlineCreditCardPayment: true,
    AllowOnlineACHPayment: true,
    AllowOnlinePayPalPayment: false,
    AllowOnlineAffirmPayment: false,
    ApplyTaxAfterDiscount: false,
    PrintStatus: 'NeedToPrint',
    EmailStatus: 'NotSet',
    ...data,
  }
}

function bill(desk: Desk, sent: Fields, before: Row | null): Fields {
  const { books } = desk
  required(sent, 'VendorRef')
  lined(sent)
  const data = transaction(desk, sent)
  data.Line = detailed(books, 'Bill', data, before)
  notNegative(linesOf(data).reduce((sum, line) => sum + lineCents(line), 0))
  data.APAccountRef ??= { value: books.account('Accounts Payable') }
  accountIs(books, refId(data.APAccountRef), 'Accounts Payable')
  const seller = books.find('Vendor', refId(data.VendorRef))?.data ?? {}
  if (seller.TermRef !== undefined) data.SalesTermRef ??= seller.TermRef
  data.DueDate ??=
    before?.data.DueDate ?? dueUnder(books, refId(data.SalesTermRef), str(data.TxnDate))
  if (before?.data.DocNumber !== undefined) data.DocNumber ??= before.data.DocNumber
  unusedDocNumber(desk, 'Bill', data, before)
  return data
}

// A payment's lines, one for each invoice or bill, of no more than that still
// owes. It is the payer's own, or that of a customer billed with it.
function payingLines(books: Books, kind: string, data: Fields, before: Row | null): Fields[] {
  const txnKind = SETTLES[kind] ?? ''
  const wanted = new Map<string, number>()
  for (const line of linesOf(data)) {
    const link = obj(arr(line.LinkedTxn)[0])
    if (arr(line.LinkedTxn).length !== 1) throw missing('LinkedTxn')
    const type = str(link.TxnType)
    if (!LINKABLE.has(type))
      throw new Fault(
        '2170',
        'Invalid Enumeration',
        `Invalid Enumeration : ${type}`,
        'LinkedTxn.TxnType',
      )
    if (type !== txnKind) throw unsupported(`a payment on a ${type}`)
    if (line.Amount === undefined) throw missing('Line.Amount')
    const amount = cents(line.Amount, 'Line.Amount')
    notNegative(amount)
    // Of two lines on one, the last counts.
    wanted.set(str(link.TxnId), amount)
  }
  const [field, party] = PARTY[kind] ?? ['', '']
  const had = new Map((before ? settled(before) : []).map((one) => [one.txnId, one.cents]))
  const payer = refId(data[field])
  const stays = refId(before?.data[field]) === payer
  return [...wanted].flatMap(([TxnId, amount]) => {
    const txn = books.find(txnKind, TxnId)
    if (txn === null) throw notFound()
    const own = had.get(TxnId)
    let owner = refId(txn.data[field])
    while (owner !== '' && owner !== payer) {
      const under = books.find(party, owner)?.data ?? {}
      owner = under.BillWithParent === true ? refId(under.ParentRef) : ''
    }
    if (owner === '' && own === undefined)
      throw new Fault(
        '620',
        'TxnID Cannot Be Linked',
        `TxnID Cannot Be Linked : ${TxnId}`,
        `${kind}.Line.LinkedTxn.TxnId`,
      )
    if (owner === '' && !stays)
      throw business(
        "You can't link a payment from a sub customer to an invoice for a different sub customer.  Uncheck the credit or edit the credit payment to be the parent customer.",
      )
    const pays = Math.min(amount, books.open(txn) + (own ?? 0))
    if (pays <= 0) return []
    return [{ Amount: dollars(pays), LinkedTxn: [{ TxnId, TxnType: txnKind }] }]
  })
}

function blank(kind: string): Row {
  return { kind, id: '', syncToken: 0, createdAt: '', updatedAt: '', data: {}, seq: 0 }
}

// What a payment's own lines leave of it.
function unapplied(row: Row): number {
  return settled(row).reduce((left, one) => left - one.cents, totalOf(row))
}

function payment(desk: Desk, sent: Fields, before: Row | null): Fields {
  required(sent, 'CustomerRef')
  const { books } = desk
  const data = transaction(desk, sent)
  data.TotalAmt = dollars(cents(data.TotalAmt ?? 0, 'TotalAmt'))
  if (data.TotalAmt < 0 || data.TotalAmt > 999_999_999) throw outOfRange('TotalAmt', data.TotalAmt)
  // One that is void stays at nothing.
  if (data.TotalAmt === 0 && !(before && totalOf(before) === 0))
    throw business('Enter a transaction amount to continue.')
  data.DepositToAccountRef ??= { value: undeposited(books) }
  const into = refId(data.DepositToAccountRef)
  if (books.accountType(into) === 'Accounts Receivable')
    throw business('The payments you entered add up to more than the amount received.')
  accountIs(books, into, 'Bank', 'Other Current Asset')
  data.Line = payingLines(books, 'Payment', data, before)
  if (unapplied({ ...blank('Payment'), data }) < 0)
    throw business(
      "The Amount Received (plus credits) can't be less than the selected charges. Also, the selected charges can't be less than the selected credits.",
    )
  return { ProcessPayment: false, ...data }
}

function billPayment(desk: Desk, sent: Fields, before: Row | null): Fields {
  // One whose bill is gone, or that is void, has no lines left.
  if (linesOf(sent).length === 0 && !(before && linesOf(before.data).length === 0))
    throw missing('Line')
  required(sent, 'VendorRef')
  const { books } = desk
  const data = transaction(desk, sent)
  const from = paidFrom(data)
  if (from === '') throw missing('CheckPayment/CreditCardPayment')
  accountIs(books, from, 'Bank', 'Credit Card')
  // The account it is paid from says how it is paid, whatever was sent.
  if (books.accountType(from) === 'Credit Card') {
    data.PayType = 'CreditCard'
    data.CreditCardPayment = { ...obj(data.CreditCardPayment), CCAccountRef: { value: from } }
    delete data.CheckPayment
  } else {
    const PrintStatus = data.PayType === 'CreditCard' ? 'NotSet' : 'NeedToPrint'
    data.PayType = 'Check'
    data.CheckPayment = {
      PrintStatus,
      ...obj(data.CheckPayment),
      BankAccountRef: { value: from },
    }
    delete data.CreditCardPayment
  }
  if (data.APAccountRef !== undefined)
    accountIs(books, refId(data.APAccountRef), 'Accounts Payable')
  data.Line = payingLines(books, 'BillPayment', data, before)
  const paid = settled({ ...blank('BillPayment'), data }).reduce((sum, one) => sum + one.cents, 0)
  data.TotalAmt = dollars(Math.max(paid, cents(data.TotalAmt ?? 0, 'TotalAmt')))
  return data
}

function complete(desk: Desk, kind: string, sent: Fields, before: Row | null): Fields {
  const { books } = desk
  const data = referenced(books, kind, sent, before)
  switch (kind) {
    case 'Customer':
      return customer(books, data, before)
    case 'Vendor':
      return vendor(books, data, before)
    case 'Item':
      return item(books, data, before)
    case 'Account':
      return account(books, data, before)
    case 'Invoice':
      return invoice(desk, data, before)
    case 'Bill':
      return bill(desk, data, before)
    case 'Payment':
      return payment(desk, data, before)
    default:
      return billPayment(desk, data, before)
  }
}

// Mark a record changed. A payment moves the version of what it settles; a
// balance that moves shows in its owner's time alone.
function touch(desk: Desk, kind: string, id: string, version: boolean): void {
  exec(
    desk.ctx.sql,
    'UPDATE QuickBooksRecord SET updatedAt = ?, syncToken = syncToken + ? WHERE tenant = ? AND kind = ? AND id = ?',
    desk.now,
    version ? 1 : 0,
    desk.ctx.tenant,
    kind,
    id,
  )
}

// What changed for others when a transaction went from `before` to `after`:
// the invoices or bills whose payments differ, and the parties whose balances
// may. `saving` is the transaction being saved itself, which counts once.
function ripple(desk: Desk, before: Row | null, after: Row | null, saving: string): void {
  const kind = (after ?? before)?.kind ?? ''
  const txnKind = SETTLES[kind] ?? ''
  const amounts = (row: Row | null): Map<string, number> =>
    new Map((row ? settled(row) : []).map((one) => [one.txnId, one.cents]))
  const [was, is] = [amounts(before), amounts(after)]
  const [field, party] = PARTY[kind] ?? ['', '']
  const parties = new Set([before, after].map((row) => refId(row?.data[field])))
  for (const id of new Set([...was.keys(), ...is.keys()])) {
    if (was.get(id) === is.get(id)) continue
    parties.add(refId(desk.books.find(txnKind, id)?.data[field]))
    if (id !== saving) touch(desk, txnKind, id, true)
  }
  for (const id of parties) touch(desk, party, id, false)
}

function save(desk: Desk, after: Row, before: Row | null, saving = ''): Row {
  const { sql, tenant } = desk.ctx
  const { kind, id } = after
  const row = { ...after, syncToken: before ? before.syncToken + 1 : 0, updatedAt: desk.now }
  const data = JSON.stringify(row.data)
  if (before)
    exec(
      sql,
      'UPDATE QuickBooksRecord SET data = ?, syncToken = ?, updatedAt = ? WHERE tenant = ? AND kind = ? AND id = ?',
      data,
      row.syncToken,
      row.updatedAt,
      tenant,
      kind,
      id,
    )
  else insert(sql, 'QuickBooksRecord', { ...row, tenant, data })
  if (row.data.DocNumber !== before?.data.DocNumber) numbered(sql, tenant, row)
  if (PARTY[kind]) {
    post(desk.reread(), row)
    // A payment is posted by whose invoice or which payables account it settles.
    for (const { payKind, payId } of desk.books.paymentsOf(kind, id)) {
      const payer = desk.books.find(payKind, payId)
      if (payer) post(desk.books, payer)
    }
    ripple(desk, before, row, saving)
    const [over] = all<{ id: string }>(
      sql,
      `SELECT accountId AS id FROM QuickBooksPosting WHERE tenant = ? GROUP BY accountId
       HAVING ABS(SUM(cents)) > 9999999999900 LIMIT 1`,
      tenant,
    )
    if (over)
      throw business(
        'An amount is either too large (> 99,999,999,999) or too small (< -99,999,999,999), or saving this transaction would result in an account balance that is too large (> 99,999,999,999) or too small (< -99,999,999,999).',
      )
  }
  return desk.reread().find(kind, id) ?? row
}

// Take payments off an invoice or bill until they come to no more than
// `limit`, the newest payment first. What comes off stays with the payment, as
// a credit it can apply elsewhere.
function release(desk: Desk, txn: Row, limit: number): void {
  const paid = desk.books.paymentsOf(txn.kind, txn.id)
  let over = paid.reduce((sum, one) => sum + one.cents, 0) - limit
  for (const one of [...paid].reverse()) {
    const payer = over > 0 ? desk.books.find(one.payKind, one.payId) : null
    if (payer === null) continue
    const Line = linesOf(payer.data).flatMap((line) => {
      const amount = cents(line.Amount, 'Line.Amount')
      if (over <= 0 || str(obj(arr(line.LinkedTxn)[0]).TxnId) !== txn.id) return [line]
      const left = Math.max(0, amount - over)
      over -= amount - left
      return left === 0 ? [] : [{ ...line, Amount: dollars(left) }]
    })
    save(desk, { ...payer, data: { ...payer.data, Line } }, payer, txn.id)
  }
}

// Where the company asks for it, put what a customer has paid and not applied
// to an invoice that is new or has another amount or customer, the first
// payment first.
function applyCredit(desk: Desk, invoice: Row): Row {
  if (preferences(desk.books).AutoApplyCredit !== true) return invoice
  const { id, kind } = invoice
  const owner = refId(invoice.data.CustomerRef)
  const start = desk.books.open(invoice)
  let owed = start
  for (const payer of desk.books.all('Payment')) {
    if (refId(payer.data.CustomerRef) !== owner) continue
    const amount = Math.min(owed, desk.books.open(payer))
    if (amount <= 0) continue
    owed -= amount
    const lines = linesOf(payer.data)
    const its = (line: Fields): boolean => str(obj(arr(line.LinkedTxn)[0]).TxnId) === id
    const had = lines.filter(its).reduce((sum, line) => sum + lineCents(line), 0)
    const line = { Amount: dollars(had + amount), LinkedTxn: [{ TxnId: id, TxnType: kind }] }
    const Line = [...lines.filter((one) => !its(one)), line]
    save(desk, { ...payer, data: { ...payer.data, Line } }, payer, id)
  }
  if (owed === start) return invoice
  touch(desk, kind, id, true)
  return desk.reread().find(kind, id) ?? invoice
}

function idOf(body: Fields): string {
  const id = typeof body.Id === 'number' ? String(body.Id) : str(body.Id)
  if (id === '') throw missing('Id')
  return id
}

// The record a change is to.
function located(desk: Desk, kind: string, body: Fields): Row {
  const id = idOf(body)
  const row = desk.books.find(kind, id)
  if (row !== null) return row
  if (kind === 'Customer') throw notFound(id, 'Id')
  if (kind === 'Vendor')
    throw new Fault(
      '2500',
      'Invalid Reference Id',
      'Validation failed',
      'ParentRef, TermRef, PaymentMethodRef, CurrencyRef, etc.',
    )
  if (kind === 'Account')
    throw new Fault('101', 'Ledger account not found', 'Ledger account not found')
  if (kind === 'Item') throw notFound()
  throw notFound('Another user has deleted this transaction.')
}

// A change has to name the version it was made from.
function fresh(row: Row, body: Fields): void {
  const { kind } = row
  const token = String(shaped('SyncToken', body.SyncToken ?? '', 'text'))
  if (token === '' && kind === 'Vendor')
    throw badProperty(
      "Field 'version' has coerced Null value for NonNull type : SyncToken",
      'SyncToken',
    )
  if (token === '' && kind === 'Account')
    throw unsupported('operation could not find resource for entity account')
  if (token !== '' && !/^-?\d+$/.test(token)) throw invalidNumber('SyncToken', token)
  if (token !== String(row.syncToken)) throw stale(kind)
}

export function add(desk: Desk, kind: string, body: Fields): Row {
  const { ids } = kindOf(kind)
  const sent = accepted(kind, body)
  if ((kind === 'Customer' || kind === 'Vendor') && cents(body.Balance ?? 0, 'Balance') !== 0)
    throw unsupported('an opening balance')
  const data = complete(desk, kind, sent, null)
  const { sql, tenant, minter } = desk.ctx
  const sharing =
    ids === 'txn' ? TRANSACTIONS : Object.keys(KINDS).filter((other) => KINDS[other]?.ids === ids)
  const last = one<{ id: number | null; seq: number | null }>(
    sql,
    `SELECT MAX(CASE WHEN kind IN (SELECT value FROM json_each(?)) AND id NOT GLOB '*[^0-9]*'
     THEN CAST(id AS INTEGER) END) AS id, MAX(seq) AS seq FROM QuickBooksRecord WHERE tenant = ?`,
    JSON.stringify(sharing),
    tenant,
  )
  const id = String(minter.next(ids, last?.id ?? 0))
  const row = { ...blank(kind), id, createdAt: desk.now, data, seq: (last?.seq ?? 0) + 1 }
  const saved = save(desk, row, null)
  return kind === 'Invoice' ? applyCredit(desk, saved) : saved
}

export function change(desk: Desk, kind: string, body: Fields): Row {
  kindOf(kind)
  const before = located(desk, kind, body)
  const read = desk.books.entity(before)
  const echo = accepted(kind, read, read)
  const sent = accepted(kind, body, read)
  const sparse = body.sparse === true || body.sparse === 'true'
  // Any change to an inactive vendor makes it active, unless it says not to.
  if (kind === 'Vendor') sent.Active ??= true
  // The answer sent back as it was read is no change, whatever it lacks.
  const whole = Object.entries(sparse ? { ...echo, ...sent } : sent)
  const same = isDeepStrictEqual(Object.fromEntries(whole.filter(([, one]) => one !== null)), echo)
  if (!same && before.data.Active === false && sent.Active !== true) {
    if (kind === 'Account') throw badProperty()
    if (kind !== 'Vendor') throw business('You cannot modify a list element that has been deleted.')
  }
  fresh(before, body)
  const [field = ''] = PARTY[kind] ?? []
  const lined = kind === 'Bill' || linesOf(sent).length > 0
  if (sparse && kind !== 'Invoice' && lined && field !== '' && sent[field] === undefined)
    throw missing(field, kind === 'Bill' ? field : kind)
  if (same) return before
  const data = complete(desk, kind, sparse ? { ...before.data, ...sent } : sent, before)
  if (isDeepStrictEqual(data, before.data)) return before
  if (kind !== 'Invoice' && kind !== 'Bill') return save(desk, { ...before, data }, before)
  const moved = refId(data[field]) !== refId(before.data[field])
  const total = totalOf({ ...before, data })
  release(desk, before, moved ? 0 : total)
  const saved = save(desk, { ...before, data }, before)
  const applies = kind === 'Invoice' && (moved || total !== totalOf(before))
  return applies ? applyCredit(desk, saved) : saved
}

export function voided(desk: Desk, kind: string, body: Fields): Row {
  const before = located(desk, kind, body)
  fresh(before, body)
  const note = str(before.data.PrivateNote)
  let data: Fields = { ...before.data, PrivateNote: note === '' ? 'Voided' : `Voided - ${note}` }
  if (kind === 'Invoice') {
    release(desk, before, 0)
    data.Line = linesOf(before.data).map((line) => {
      if (isNote(line)) return line
      const type = str(line.DetailType)
      const { UnitPrice, Qty, ...detail } = obj(line[type])
      const quantity = UnitPrice === undefined && Qty === undefined ? {} : { Qty: 0 }
      return { ...line, Amount: 0, [type]: { ...detail, ...quantity } }
    })
  } else data = { ...data, TotalAmt: 0, Line: [] }
  return save(desk, { ...before, data }, before)
}

// Delete a transaction, at whatever version. What was paid of it stays with
// its payments, as credit.
export function removed(desk: Desk, kind: string, body: Fields): Row {
  const id = idOf(body)
  required(body, 'SyncToken')
  const row = desk.books.find(kind, id)
  if (row === null) throw notFound()
  const buyer = desk.books.find('Customer', refId(row.data.CustomerRef))
  if (kind === 'Invoice' && buyer?.data.Active === false)
    throw restore('Customer', desk.books.ownName(buyer))
  release(desk, row, 0)
  const { sql, tenant } = desk.ctx
  unpost(sql, tenant, kind, row.id)
  remove(sql, 'QuickBooksRecord', { tenant, kind, id: row.id })
  ripple(desk, row, null, '')
  return row
}
