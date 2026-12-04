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

export type Values = Record<string, string | null>

export interface Filter {
  propertyName: string
  operator: string
  value?: string
  values?: string[]
  highValue?: string
}

export interface Search {
  filterGroups?: { filters: Filter[] }[]
  sorts?: { propertyName: string; direction?: string }[]
  query?: string
  properties?: string[]
  limit?: number
  after?: string
}

const MAX_GROUPS = 5
const MAX_FILTERS = 6
const MAX_TOTAL_FILTERS = 18

const NUMBER = /^-?\d+(\.\d+)?$/
const DAY = /^\d{4}-\d{2}-\d{2}/

/** Each filter limit a search breaks; repeated filters and groups count once. */
export function limitsBroken(search: Search): string[] {
  const groups = new Set(
    (search.filterGroups ?? []).map((group) =>
      JSON.stringify([...new Set(group.filters.map((filter) => JSON.stringify(filter)))]),
    ),
  )
  const sizes = [...groups].map((group) => (JSON.parse(group) as string[]).length)
  const most = Math.max(0, ...sizes)
  const total = sizes.reduce((sum, size) => sum + size, 0)
  const checks: [string, number, number][] = [
    ['filterGroups', groups.size, MAX_GROUPS],
    ['filters per filter group', most, MAX_FILTERS],
    ['total filters across filter groups', total, MAX_TOTAL_FILTERS],
  ]
  return checks
    .filter(([, count, max]) => count > max)
    .map(([what, count, max]) => `too many ${what} (count: ${count}, max allowed: ${max})`)
}

function tokens(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}*]+/gu) ?? []
}

// Numbers compare as numbers and dates as moments, one a filter names by its
// epoch milliseconds too; any other text as text.
export function compare(a: string, b: string): number {
  if (NUMBER.test(a) && NUMBER.test(b)) return Number(a) - Number(b)
  if (DAY.test(a) && DAY.test(b)) return Date.parse(a) - Date.parse(b)
  if (DAY.test(a) && NUMBER.test(b)) return Date.parse(a) - Number(b)
  return a < b ? -1 : a > b ? 1 : 0
}

// Every wanted word is one of the value's words; a `*` stands for any ending or start.
function holdsToken(value: string, wanted: string): boolean {
  const held = tokens(value)
  return tokens(wanted).every((word) => {
    const pattern = new RegExp(`^${word.replaceAll('*', '.*')}$`, 'u')
    return held.some((token) => pattern.test(token))
  })
}

function matches(values: Values, filter: Filter): boolean {
  const held = values[filter.propertyName] ?? ''
  const wanted = filter.value ?? ''
  const listed = (filter.values ?? []).some((v) => v.toLowerCase() === held.toLowerCase())
  const same = compare(held.toLowerCase(), wanted.toLowerCase())
  // A negative operator also meets a record whose property is empty.
  switch (filter.operator) {
    case 'NOT_HAS_PROPERTY':
      return held === ''
    case 'NEQ':
      return same !== 0
    case 'NOT_IN':
      return !listed
    case 'NOT_CONTAINS_TOKEN':
      return !holdsToken(held, wanted)
  }
  if (held === '') return false
  switch (filter.operator) {
    case 'HAS_PROPERTY':
      return true
    case 'EQ':
      return same === 0
    case 'GT':
      return same > 0
    case 'GTE':
      return same >= 0
    case 'LT':
      return same < 0
    case 'LTE':
      return same <= 0
    case 'BETWEEN':
      return same >= 0 && compare(held, filter.highValue ?? '') <= 0
    case 'IN':
      return listed
    case 'CONTAINS_TOKEN':
      return holdsToken(held, wanted)
    default:
      return false
  }
}

/** Whether a record meets a search: any group, all of its filters. */
export function found(values: Values, search: Search): boolean {
  const groups = search.filterGroups ?? []
  const words = search.query ?? ''
  if (words !== '' && !holdsToken(Object.values(values).join(' '), words)) return false
  return groups.length === 0 || groups.some((g) => g.filters.every((f) => matches(values, f)))
}
