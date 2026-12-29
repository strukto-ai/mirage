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

import { createHash } from 'node:crypto'

import type { JsonValue, Reply } from '../../../engine/index.ts'
import { addressKey } from '../store/mailbox.ts'
import type { GwsState } from '../store/state.ts'
import type { Person, PersonSource } from '../store/types.ts'
import { asObj, asObjArr, asStr, isObj } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { invalidArgument } from '../wire/reply.ts'

const DOCS = 'https://developers.google.com/people/api/rest/v1'
const MY_CONTACTS = 'contactGroups/myContacts'
const SEARCHED: readonly (readonly [string, readonly string[]])[] = [
  ['names', ['displayName']],
  ['nicknames', ['value']],
  ['emailAddresses', ['value']],
  ['phoneNumbers', ['value']],
  ['organizations', ['name']],
]
const WORD_RE = /[\s.,\-_'+/()@]+/

// The person fields a mask may name, as the API's reference lists them.
const FIELDS: ReadonlySet<string> = new Set([
  'addresses',
  'ageRanges',
  'biographies',
  'birthdays',
  'calendarUrls',
  'clientData',
  'coverPhotos',
  'emailAddresses',
  'events',
  'externalIds',
  'genders',
  'imClients',
  'interests',
  'locales',
  'locations',
  'memberships',
  'metadata',
  'miscKeywords',
  'names',
  'nicknames',
  'occupations',
  'organizations',
  'phoneNumbers',
  'photos',
  'relations',
  'sipAddresses',
  'skills',
  'urls',
  'userDefined',
])

export const SINGLETONS = ['biographies', 'birthdays', 'genders', 'names']

// The fields an update may name: every one but those Google derives.
const UPDATABLE: ReadonlySet<string> = new Set(
  [...FIELDS].filter(
    (f) => !['ageRanges', 'coverPhotos', 'metadata', 'photos', 'skills'].includes(f),
  ),
)
const OTHER: ReadonlySet<string> = new Set([
  'emailAddresses',
  'metadata',
  'names',
  'phoneNumbers',
  'photos',
])

// What a mask names, or the 400 that answers one missing or naming a field the
// API has none of. A readMask is refused under personFields' name.
export function readMask(
  query: URLSearchParams,
  name: 'personFields' | 'readMask' | 'updatePersonFields',
): ReadonlySet<string> | Reply {
  const raw = query.get(name) ?? ''
  const updating = name === 'updatePersonFields'
  const where = `Valid paths are documented at ${DOCS}/people/${updating ? 'updateContact' : 'get'}.`
  if (raw === '') {
    const what = name === 'readMask' ? name : `${name} mask`
    return invalidArgument(`${what} is required. Please specify one or more valid paths. ${where}`)
  }
  const paths = raw.split(',').map((p) => p.trim())
  const unknown = paths.find((p) => !(updating ? UPDATABLE : FIELDS).has(p))
  if (unknown !== undefined) {
    const mask = updating ? name : 'personFields'
    return invalidArgument(`Invalid ${mask} mask path: "${unknown}". ${where}`)
  }
  return new Set(paths)
}

// The mask of a read of Other contacts, which hold few of the fields.
export function otherMask(query: URLSearchParams): ReadonlySet<string> | Reply {
  if ((query.get('readMask') ?? '') === '') {
    return invalidArgument('readMask is required. Please specify one or more valid paths.')
  }
  const mask = readMask(query, 'readMask')
  if (!isMask(mask)) return mask
  const refused = [...mask].find((field) => !OTHER.has(field))
  return refused === undefined
    ? mask
    : invalidArgument(`Request field '${refused}' not allowed for other contacts read requests.`)
}

export function isMask(v: ReadonlySet<string> | Reply): v is ReadonlySet<string> {
  return v instanceof Set
}

export function etagOf(id: string, updated: string): string {
  return `%${Buffer.from(`${id} ${updated}`).toString('base64')}`
}

// The time of a change, always past the one before it, whose etag it spends.
export function changedAt(st: GwsState, before = ''): string {
  const [now, last] = [st.nowMs(), Date.parse(before)]
  return new Date(last >= now ? last + 1 : now).toISOString()
}

// The directory is everybody's, and any other person their owner's alone.
function isReached(st: GwsState, person: Person): boolean {
  return person.source === 'DOMAIN_PROFILE' || st.isOwn(person.owner)
}

export function peopleOf(st: GwsState, source: PersonSource): Person[] {
  return [...st.people.values()].filter((p) => p.source === source && isReached(st, p))
}

// The asker's profile where no row gives one: an id and names made from their address and name.
function profileOf(st: GwsState): Person {
  const { emailAddress, displayName } = st.account()
  const [givenName = '', ...rest] = displayName.split(' ')
  const digest = createHash('sha256').update(addressKey(emailAddress)).digest('hex')
  const id = String(BigInt(`0x${digest}`)).slice(0, 21)
  const name = { givenName, ...(rest.length === 0 ? {} : { familyName: rest.join(' ') }) }
  return {
    id: `people/${id}`,
    source: 'PROFILE',
    owner: emailAddress,
    fields: { names: [name], emailAddresses: [{ value: emailAddress }] },
    updated: new Date(st.epochMs).toISOString(),
  }
}

// `people/me` is the asker's own profile.
export function personAt(st: GwsState, resourceName: string): Person | undefined {
  const person = st.people.get(resourceName)
  const asMe = resourceName === 'people/me'
  if (!asMe && person !== undefined && isReached(st, person)) return person
  const made = profileOf(st)
  if (!asMe && resourceName !== made.id) return undefined
  const me = peopleOf(st, 'PROFILE')[0] ?? made
  return asMe || resourceName === me.id ? me : undefined
}

// The read-only halves of a name, which Google derives from the parts.
function nameOf(entry: JsonObj): JsonObj {
  const given = asStr(entry.givenName) ?? ''
  const family = asStr(entry.familyName) ?? ''
  const display = asStr(entry.unstructuredName) ?? [given, family].filter(Boolean).join(' ')
  return {
    displayName: display,
    ...entry,
    displayNameLastFirst: family !== '' && given !== '' ? `${family}, ${given}` : display,
    unstructuredName: display,
  }
}

// A number as E.164, where its digits say so: a US one needs no prefix.
function canonical(value: string): JsonObj {
  const digits = value.replace(/\D/g, '')
  if (value.trim().startsWith('+')) return { canonicalForm: `+${digits}` }
  if (digits.length === 10) return { canonicalForm: `+1${digits}` }
  return digits.length === 11 && digits.startsWith('1') ? { canonicalForm: `+${digits}` } : {}
}

// What Google adds to an entry of a field.
function entryOf(field: string, entry: JsonObj): JsonObj {
  if (field === 'names') return nameOf(entry)
  if (field === 'phoneNumbers') return { ...entry, ...canonical(asStr(entry.value) ?? '') }
  if (field === 'biographies') return { contentType: 'TEXT_PLAIN', ...entry }
  return entry
}

function fieldsOf(person: Person): JsonObj {
  const out: JsonObj = {}
  const source = { type: person.source, id: person.id.split('/')[1] ?? '' }
  for (const [field, value] of Object.entries(person.fields)) {
    out[field] = asObjArr(value).map((entry, i): JsonObj => ({
      metadata: {
        ...(i === 0 && field !== 'memberships' ? { primary: true } : {}),
        source,
        ...(i === 0 && field === 'names' ? { sourcePrimary: true } : {}),
      },
      ...entryOf(field, entry),
    }))
  }
  return out
}

export function fmtPerson(person: Person, mask: ReadonlySet<string>): JsonObj {
  const fields = fieldsOf(person)
  const etag = etagOf(person.id, person.updated)
  return {
    resourceName: person.id,
    etag,
    ...(mask.has('metadata')
      ? {
          metadata: {
            sources: [
              {
                type: person.source,
                id: person.id.split('/')[1] ?? '',
                etag,
                updateTime: person.updated,
              },
            ],
            objectType: 'PERSON',
          },
        }
      : {}),
    ...Object.fromEntries(Object.entries(fields).filter(([field]) => mask.has(field))),
  }
}

function wordsOf(text: string): string[] {
  return text.toLowerCase().split(WORD_RE).filter(Boolean)
}

// A query matches a person when each of its words is a word of the fields the
// API searches, in any order, the last one only its start: `smith jo` finds
// "John Smith", `jo smith` does not. Google also knows short names (Trish for
// Patricia), which this does not model.
export function searchPeople(people: Person[], query: string): Person[] {
  const asked = wordsOf(query)
  const last = asked.pop()
  if (last === undefined || query.trim().startsWith('@')) return []
  return people.filter((person) => {
    const fields = fieldsOf(person)
    const held = SEARCHED.flatMap(([field, keys]) =>
      asObjArr(fields[field]).flatMap((entry) =>
        keys.flatMap((key) => wordsOf(asStr(entry[key]) ?? '')),
      ),
    )
    return asked.every((word) => held.includes(word)) && held.some((w) => w.startsWith(last))
  })
}

// The fields of a body a caller may write: every list but the read-only ones.
export function writable(body: JsonObj): JsonObj {
  return Object.fromEntries(
    Object.entries(body).filter(([k, v]) => FIELDS.has(k) && k !== 'metadata' && Array.isArray(v)),
  )
}

function membership(group: string): JsonObj {
  return {
    contactGroupMembership: {
      contactGroupId: group.split('/')[1] ?? '',
      contactGroupResourceName: group,
    },
  }
}

export function groupsOf({ fields }: Pick<Person, 'fields'>): string[] {
  return asObjArr(fields.memberships).flatMap(
    (m) => asStr(asObj(m.contactGroupMembership).contactGroupResourceName) ?? [],
  )
}

// A contact is always in a group: in myContacts when no other is left.
export function setGroups(person: Person, groups: readonly string[]): void {
  const kept = groups.length === 0 ? [MY_CONTACTS] : groups
  person.fields.memberships = [...new Set(kept)].map(membership)
}

// An id nobody's contact has yet: a world may bring its own in the same shape.
function freeId(st: GwsState, source: PersonSource, reserved?: ReadonlySet<string>): string {
  const kind = source === 'OTHER_CONTACT' ? 'otherContacts' : 'people'
  const next = (): string => `${kind}/c${st.nextId('contact').slice('contact'.length)}`
  let id = next()
  while (st.people.has(id) || reserved?.has(id)) id = next()
  return id
}

export function addPerson(
  st: GwsState,
  source: PersonSource,
  fields: JsonObj,
  id?: string,
  owner = st.viewer ?? null,
  reserved?: ReadonlySet<string>,
): Person {
  id ??= freeId(st, source, reserved)
  const person: Person = { id, source, owner, fields, updated: st.now() }
  if (source === 'CONTACT') setGroups(person, [MY_CONTACTS, ...groupsOf(person)])
  st.people.set(id, person)
  return person
}

export function hasSource(v: JsonValue | undefined): v is PersonSource {
  return v === 'CONTACT' || v === 'OTHER_CONTACT' || v === 'DOMAIN_PROFILE' || v === 'PROFILE'
}

// The etag a write carries: the person's, or that of the source it updates.
export function sentEtag(body: JsonObj): string | undefined {
  const sources = asObjArr(asObj(body.metadata).sources)
  return asStr(body.etag) ?? asStr(sources.find((s) => isObj(s) && s.etag !== undefined)?.etag)
}
