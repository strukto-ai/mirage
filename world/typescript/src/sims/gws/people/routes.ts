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

import type { Route, Reply } from '../../../engine/index.ts'
import type { GwsState } from '../store/state.ts'
import type { ContactGroup, Person, PersonSource } from '../store/types.ts'
import { asObj, asObjArr, asStr, asStrArr } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { googleError, invalidArgument, ok, unknownRoute, verbOf } from '../wire/reply.ts'
import { route } from '../wire/route.ts'
import {
  SINGLETONS,
  addPerson,
  changedAt,
  etagOf,
  fmtPerson,
  groupsOf,
  isMask,
  otherMask,
  peopleOf,
  personAt,
  readMask,
  searchPeople,
  sentEtag,
  setGroups,
  writable,
} from './person.ts'
import type { GwsCtx } from '../wire/route.ts'

const NO_ENTITY = googleError(404, 'Requested entity was not found.', 'NOT_FOUND')
const SYSTEM_GROUPS: readonly (readonly [string, string])[] = [
  ['starred', 'Starred'],
  ['friends', 'Friends'],
  ['family', 'Family'],
  ['coworkers', 'Coworkers'],
  ['myContacts', 'My Contacts'],
  ['chatBuddies', 'Chat contacts'],
  ['all', 'All Contacts'],
  ['blocked', 'Blocked'],
]
const SORTS: Record<string, (p: Person) => string> = {
  LAST_MODIFIED_ASCENDING: (p) => p.updated,
  LAST_MODIFIED_DESCENDING: (p) => p.updated,
  FIRST_NAME_ASCENDING: (p) => asStr(asObjArr(p.fields.names)[0]?.givenName) ?? '',
  LAST_NAME_ASCENDING: (p) => asStr(asObjArr(p.fields.names)[0]?.familyName) ?? '',
}

// One page of a list, and the token the next page is asked with: the index it
// starts at.
function page<T>(ctx: GwsCtx, all: T[], size: number, most: number): [T[], JsonObj] {
  const asked = Number(ctx.query.get('pageSize') ?? 0)
  const count = Math.min(asked > 0 ? asked : size, most)
  const start = Number(ctx.query.get('pageToken') ?? 0)
  const end = start + count
  return [all.slice(start, end), end < all.length ? { nextPageToken: String(end) } : {}]
}

function connections(ctx: GwsCtx): Reply {
  const mask = readMask(ctx.query, 'personFields')
  if (!isMask(mask)) return mask
  if (ctx.params.id !== 'me') return invalidArgument('Only "people/me" resource is supported.')
  const order = ctx.query.get('sortOrder') ?? 'LAST_MODIFIED_ASCENDING'
  const key = Object.hasOwn(SORTS, order) ? SORTS[order] : undefined
  if (key === undefined) {
    return invalidArgument(
      `Invalid value at 'sort_order' (type.googleapis.com/google.people.v1.ListConnectionsRequest.SortOrder), "${order}"`,
    )
  }
  const all = peopleOf(ctx.db, 'CONTACT').sort((a, b) =>
    key(a) < key(b) ? -1 : Number(key(a) > key(b)),
  )
  if (order === 'LAST_MODIFIED_DESCENDING') all.reverse()
  if (all.length === 0) return ok({})
  const [some, next] = page(ctx, all, 100, 1000)
  return ok({
    connections: some.map((p) => fmtPerson(p, mask)),
    ...next,
    totalPeople: all.length,
    totalItems: all.length,
  })
}

function search(ctx: GwsCtx, source: PersonSource): Reply {
  const mask = source === 'CONTACT' ? readMask(ctx.query, 'readMask') : otherMask(ctx.query)
  if (!isMask(mask)) return mask
  const found = searchPeople(peopleOf(ctx.db, source), ctx.query.get('query') ?? '')
  const [some] = page(ctx, found, 10, 30)
  return ok(some.length === 0 ? {} : { results: some.map((p) => ({ person: fmtPerson(p, mask) })) })
}

function directory(ctx: GwsCtx, searching: boolean): Reply {
  const mask = readMask(ctx.query, 'readMask')
  if (!isMask(mask)) return mask
  if (!ctx.query.has('sources')) return invalidArgument('Must request at least one source.')
  const all = peopleOf(ctx.db, 'DOMAIN_PROFILE')
  const people = searching ? searchPeople(all, ctx.query.get('query') ?? '') : all
  if (people.length === 0) return ok({})
  const [some, next] = page(ctx, people, 100, searching ? 500 : 1000)
  return ok({
    people: some.map((p) => fmtPerson(p, mask)),
    ...next,
    ...(searching ? { totalSize: people.length } : {}),
  })
}

function otherContacts(ctx: GwsCtx): Reply {
  const mask = otherMask(ctx.query)
  if (!isMask(mask)) return mask
  const all = peopleOf(ctx.db, 'OTHER_CONTACT')
  if (all.length === 0) return ok({})
  const [some, next] = page(ctx, all, 100, 1000)
  return ok({
    otherContacts: some.map((p) => fmtPerson(p, mask)),
    ...next,
    totalSize: all.length,
  })
}

function batchGet(ctx: GwsCtx): Reply {
  const mask = readMask(ctx.query, 'personFields')
  if (!isMask(mask)) return mask
  const names = ctx.query.getAll('resourceNames')
  if (names.length === 0) return invalidArgument('Request must contain at least one resource name.')
  return ok({
    responses: names.map((name): JsonObj => {
      const person = personAt(ctx.db, name)
      return person === undefined
        ? {
            httpStatusCode: 404,
            requestedResourceName: name,
            status: { code: 5, message: 'Requested entity was not found.' },
          }
        : {
            httpStatusCode: 200,
            person: fmtPerson(person, mask),
            requestedResourceName: name,
            status: {},
          }
    }),
  })
}

// What a write answers with, the fields its mask names or every one. A mask
// Google refuses leaves the contact as it was.
function written(
  asked: URLSearchParams,
  name: 'personFields' | 'readMask',
  write: () => Person,
): Reply {
  const mask = asked.has(name) ? readMask(asked, name) : null
  if (mask !== null && !isMask(mask)) return mask
  const person = write()
  return ok(fmtPerson(person, mask ?? new Set([...Object.keys(person.fields), 'metadata'])))
}

function tooMany(fields: JsonObj): Reply | null {
  const field = SINGLETONS.find((name) => asObjArr(fields[name]).length > 1)
  return field === undefined
    ? null
    : invalidArgument(`Cannot have more than one person.${field} per source.`)
}

// Other system groups allow removals only.
function refuseAddition(id: string): Reply | null {
  if (id === 'myContacts' || id === 'starred') return null
  return SYSTEM_GROUPS.some(([name]) => name === id)
    ? invalidArgument('Cannot add members to this system group.')
    : null
}

function checkMemberships(st: GwsState, fields: JsonObj, held?: string[]): Reply | null {
  const groups = groupsOf({ fields })
  if (held !== undefined && groups.length === 0)
    return invalidArgument('A contact must have at least one contact group membership.')
  for (const group of groups) {
    if (held?.includes(group)) continue
    const id = group.split('/')[1] ?? ''
    if (groupRow(st, id)?.resourceName !== group) return NO_ENTITY
    const refused = refuseAddition(id)
    if (refused !== null) return refused
  }
  return null
}

function createContact(ctx: GwsCtx): Reply {
  const body = asObj(ctx.json())
  if (Object.keys(body).length === 0) return invalidArgument('Request must contain a person.')
  const fields = writable(body)
  const add = (): Person => addPerson(ctx.db, 'CONTACT', fields)
  return (
    tooMany(fields) ?? checkMemberships(ctx.db, fields) ?? written(ctx.query, 'personFields', add)
  )
}

function updateContact(ctx: GwsCtx, person: Person): Reply {
  const mask = readMask(ctx.query, 'updatePersonFields')
  if (!isMask(mask)) return mask
  const body = asObj(ctx.json())
  const etag = sentEtag(body)
  if (etag === undefined) {
    return invalidArgument(
      'Request must set person.etag or person.metadata.sources.etag for the source that is being updated.',
    )
  }
  if (etag !== etagOf(person.id, person.updated)) {
    return googleError(
      400,
      'Request person.etag is different than the current person.etag. Clear local cache and get the latest person.',
      'FAILED_PRECONDITION',
    )
  }
  const fields = writable(body)
  const refused =
    tooMany(fields) ??
    (mask.has('memberships') ? checkMemberships(ctx.db, fields, groupsOf(person)) : null)
  if (refused !== null) return refused
  return written(ctx.query, 'personFields', () => {
    for (const field of mask) {
      if (fields[field] === undefined) Reflect.deleteProperty(person.fields, field)
      else person.fields[field] = fields[field]
    }
    setGroups(person, groupsOf(person))
    person.updated = changedAt(ctx.db, person.updated)
    return person
  })
}

function membersOf(st: GwsState, id: string): Person[] {
  return peopleOf(st, 'CONTACT').filter(
    (p) => id === 'all' || groupsOf(p).includes(`contactGroups/${id}`),
  )
}

// The asker's own groups, by id.
function groupsIn(st: GwsState): Map<string, ContactGroup> {
  return new Map([...st.contactGroups].filter(([, group]) => st.isOwn(group.owner)))
}

function groupRow(st: GwsState, id: string): JsonObj | null {
  const system = SYSTEM_GROUPS.find(([name]) => name === id)
  const held = st.contactGroups.get(id)
  const group = held !== undefined && st.isOwn(held.owner) ? held : undefined
  const name = system?.[0] ?? group?.name
  if (name === undefined) return null
  const resourceName = `contactGroups/${id}`
  const members = membersOf(st, id)
  return {
    resourceName,
    ...(group === undefined
      ? {}
      : { etag: etagOf(id, group.updated), metadata: { updateTime: group.updated } }),
    groupType: system === undefined ? 'USER_CONTACT_GROUP' : 'SYSTEM_CONTACT_GROUP',
    name,
    formattedName: system?.[1] ?? name,
    ...(members.length > 0 ? { memberCount: members.length } : {}),
  }
}

function listGroups(ctx: GwsCtx): Reply {
  const ids = [...groupsIn(ctx.db).keys(), ...SYSTEM_GROUPS.map(([id]) => id)]
  const rows = ids.flatMap((id) => groupRow(ctx.db, id) ?? [])
  const [some, next] = page(ctx, rows, 30, 1000)
  return ok({ contactGroups: some, ...next, totalItems: rows.length })
}

function getGroup(ctx: GwsCtx): Reply {
  const row = groupRow(ctx.db, ctx.params.id ?? '')
  if (row === null) return NO_ENTITY
  const most = Number(ctx.query.get('maxMembers') ?? 0)
  const members = membersOf(ctx.db, ctx.params.id ?? '')
    .slice(0, most)
    .map((p) => p.id)
  return ok(members.length === 0 ? row : { ...row, memberResourceNames: members })
}

function freeGroupId(st: GwsState): string {
  let id = st.nextId('group')
  while (st.contactGroups.has(id)) id = st.nextId('group')
  return id
}

function nameTaken(st: GwsState, name: string, id?: string): boolean {
  return [...groupsIn(st)].some(([other, group]) => other !== id && group.name === name)
}

function writeGroup(ctx: GwsCtx, id: string): Reply {
  const name = asStr(asObj(asObj(ctx.json()).contactGroup).name) ?? ''
  if (name.trim() === '')
    return invalidArgument('Contact group name is empty, expected to be non empty.')
  if (nameTaken(ctx.db, name, id)) {
    return googleError(409, 'Contact group name already exists.', 'ALREADY_EXISTS')
  }
  const owner = ctx.db.viewer ?? null
  const updated = changedAt(ctx.db, ctx.db.contactGroups.get(id)?.updated)
  ctx.db.contactGroups.set(id, { name, owner, updated })
  return ok(groupRow(ctx.db, id) ?? {})
}

// Gives a group a new name, which live comes with the etag the group was read with.
function renameGroup(ctx: GwsCtx): Reply {
  const id = ctx.params.id ?? ''
  const etag = asStr(asObj(asObj(ctx.json()).contactGroup).etag) ?? ''
  if (etag === '') return invalidArgument('Fingerprint is missing.')
  const refused = ownGroup(ctx)
  if (refused !== null) return refused
  if (etag !== etagOf(id, ctx.db.contactGroups.get(id)?.updated ?? '')) {
    return googleError(
      409,
      'Contact group etag is outdated. Clear the cache and get the latest contact group to set the etag.',
      'ABORTED',
    )
  }
  return writeGroup(ctx, id)
}

// What refuses a change to a group the caller does not own.
function ownGroup(ctx: GwsCtx): Reply | null {
  const id = ctx.params.id ?? ''
  if (SYSTEM_GROUPS.some(([name]) => name === id))
    return invalidArgument('Cannot modify a system group.')
  return groupsIn(ctx.db).has(id) ? null : NO_ENTITY
}

function deleteGroup(ctx: GwsCtx, id: string): Reply {
  const resourceName = `contactGroups/${id}`
  const deleting = ctx.query.get('deleteContacts') === 'true'
  for (const person of peopleOf(ctx.db, 'CONTACT')) {
    if (!groupsOf(person).includes(resourceName)) continue
    if (deleting) ctx.db.people.delete(person.id)
    else {
      setGroups(
        person,
        groupsOf(person).filter((g) => g !== resourceName),
      )
      person.updated = changedAt(ctx.db, person.updated)
    }
  }
  ctx.db.contactGroups.delete(id)
  return ok({})
}

function modifyMembers(ctx: GwsCtx): Reply {
  const id = ctx.params.id ?? ''
  const resourceName = `contactGroups/${id}`
  const body = asObj(ctx.json())
  const [added, removed] = [body.resourceNamesToAdd, body.resourceNamesToRemove].map(
    (names) => asStrArr(names) ?? [],
  ) as [string[], string[]]
  const named = [...added, ...removed]
  if (named.length === 0) {
    return invalidArgument(
      'No contact resource names specified. Please add a contact resource name to either the contact_resource_names_to_add or contact_resource_names_to_remove lists.',
    )
  }
  // Live, the contacts are looked for first, and only then the group.
  if (groupRow(ctx.db, id) === null) {
    return named.every((name) => personAt(ctx.db, name)?.source !== 'CONTACT')
      ? ok({ notFoundResourceNames: named })
      : googleError(404, `Contact group resource name ${resourceName} was not found.`, 'NOT_FOUND')
  }
  const refused = added.length > 0 ? refuseAddition(id) : null
  if (refused !== null) return refused
  const missing: string[] = []
  const last: string[] = []
  const edit = (names: string[], change: (groups: string[]) => string[]): void => {
    for (const name of names) {
      const person = personAt(ctx.db, name)
      const groups = person?.source === 'CONTACT' ? change(groupsOf(person)) : null
      if (person === undefined || groups === null) missing.push(name)
      else if (groups.length === 0) last.push(name)
      else {
        setGroups(person, groups)
        person.updated = changedAt(ctx.db, person.updated)
      }
    }
  }
  edit(added, (groups) => [...groups, resourceName])
  edit(removed, (groups) => groups.filter((g) => g !== resourceName))
  return ok({
    ...(missing.length === 0 ? {} : { notFoundResourceNames: missing }),
    ...(last.length === 0 ? {} : { canNotRemoveLastContactGroupResourceNames: last }),
  })
}

function copyOther(ctx: GwsCtx, person: Person): Reply {
  const body = asObj(ctx.json())
  const mask = asStr(body.copyMask)
  if (mask === undefined)
    return invalidArgument('copyMask is required. Please specify one or more valid paths.')
  const kept = mask.split(',').map((field) => field.trim())
  const fields = Object.fromEntries(
    Object.entries(person.fields).filter(([field]) => kept.includes(field)),
  )
  const read = asStr(body.readMask)
  return written(
    new URLSearchParams(read === undefined ? {} : { readMask: read }),
    'readMask',
    () => addPerson(ctx.db, 'CONTACT', fields),
  )
}

// A verb ends the path's last segment (`people:searchContacts`), which the
// route reads as a parameter and peels here.
export function peopleRoutes(): Route[] {
  const reads = (ctx: GwsCtx): Reply => {
    const op = ctx.params.op ?? ''
    if (op === ':searchContacts') return search(ctx, 'CONTACT')
    if (op === ':batchGet') return batchGet(ctx)
    if (op === ':listDirectoryPeople') return directory(ctx, false)
    if (op === ':searchDirectoryPeople') return directory(ctx, true)
    return unknownRoute('GET', ctx.url.pathname)
  }
  // Runs a verb on the person its path names, of the source the verb takes.
  const onPerson = (
    source: PersonSource,
    verb: string,
    act: (ctx: GwsCtx, person: Person) => Reply,
  ) => {
    return (ctx: GwsCtx): Reply => {
      const name = verbOf(ctx.url.pathname.slice('/v1/'.length), verb)
      const person = personAt(ctx.db, name ?? '')
      return person?.source === source ? act(ctx, person) : NO_ENTITY
    }
  }
  return [
    route('GET', '/v1/people/:id/connections', connections),
    route('GET', '/v1/people/:id', (ctx) => {
      const mask = readMask(ctx.query, 'personFields')
      if (!isMask(mask)) return mask
      const person = personAt(ctx.db, `people/${ctx.params.id ?? ''}`)
      return person === undefined ? NO_ENTITY : ok(fmtPerson(person, mask))
    }),
    route('GET', '/v1/people:op', reads),
    route(
      'POST',
      '/v1/people:op',
      (ctx) =>
        ctx.params.op === ':createContact'
          ? createContact(ctx)
          : unknownRoute('POST', ctx.url.pathname),
      { write: true },
    ),
    route('PATCH', '/v1/people/:target', onPerson('CONTACT', 'updateContact', updateContact), {
      write: true,
    }),
    route(
      'DELETE',
      '/v1/people/:target',
      onPerson('CONTACT', 'deleteContact', (ctx, person) => {
        ctx.db.people.delete(person.id)
        return ok({})
      }),
      { write: true },
    ),
    route('GET', '/v1/otherContacts', otherContacts),
    route('GET', '/v1/otherContacts:op', (ctx) =>
      ctx.params.op === ':search'
        ? search(ctx, 'OTHER_CONTACT')
        : unknownRoute('GET', ctx.url.pathname),
    ),
    route(
      'POST',
      '/v1/otherContacts/:target',
      onPerson('OTHER_CONTACT', 'copyOtherContactToMyContactsGroup', copyOther),
      { write: true },
    ),
    route('GET', '/v1/contactGroups', listGroups),
    route('POST', '/v1/contactGroups', (ctx) => writeGroup(ctx, freeGroupId(ctx.db)), {
      write: true,
    }),
    route('GET', '/v1/contactGroups/:id', getGroup),
    route('PUT', '/v1/contactGroups/:id', renameGroup, { write: true }),
    route(
      'DELETE',
      '/v1/contactGroups/:id',
      (ctx) => ownGroup(ctx) ?? deleteGroup(ctx, ctx.params.id ?? ''),
      { write: true },
    ),
    route('POST', '/v1/contactGroups/:id/members:op', modifyMembers, { write: true }),
  ]
}
