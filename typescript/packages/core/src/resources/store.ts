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

import { uuid7 } from '../utils/ids.ts'
import { isPlainObject } from '../utils/records.ts'
import type { ResourceStore } from './base.ts'
import { CONNECTION_SECRETS } from '../auth/constants.ts'
import { InvalidConnection } from '../auth/errors.ts'
import {
  providerEndpoints,
  validateConnection,
  validatePublicConnection,
} from '../auth/validation.ts'
import { ENTRY_KINDS, NAME, NOUN } from './constants.ts'
import { ResourceError } from './errors.ts'
import type {
  Entry,
  EntryInput,
  EntryKind,
  Fields,
  Policy,
  ResourceKind,
  ResourceRecords,
  RevealedEntry,
  Sealer,
  Template,
  TemplateInput,
} from './types.ts'
import { compareCodePoints } from '../stdlib/str.ts'
import { sortedJson } from '../stdlib/json.ts'

const POLICY = 'policy'
const TEMPLATE = 'template'

function checkRevision(
  kind: EntryKind,
  current: Fields,
  expected: string | undefined,
  operation: string,
): void {
  if (kind === 'connection' && expected !== undefined && (current.revision ?? '') !== expected) {
    throw new ResourceError('conflict', `connection changed during ${operation}`)
  }
}

/** Limit saved references to the daemon's built-in credential sources. */
function validSource(pointer: Readonly<Record<string, unknown>>): boolean {
  const { from, key, ref = '' } = pointer
  if (typeof key !== 'string' || !key.trim() || typeof ref !== 'string') return false
  if (from === 'env') return !ref && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
  if (from === 'aws-sm') return !!ref.trim()
  if (from === '1password' && ref.startsWith('op://')) {
    const parts = ref.slice(5).split('/')
    return (
      parts.length >= 2 &&
      parts.every((part) => part.trim()) &&
      (parts.length === 2 || parts.at(-1) === key)
    )
  }
  return false
}

/** Expose only the validated source names of a connection's credentials. */
function credentialSources(kind: EntryKind, sealed: Fields): Pick<Entry, 'credentialSources'> {
  if (kind !== 'connection') return {}
  const sources: Record<string, string> = {}
  for (const [name, value] of Object.entries(sealed)) {
    if (isPlainObject(value) && typeof value.from === 'string') sources[name] = value.from
  }
  return Object.keys(sources).length ? { credentialSources: sources } : {}
}

function validateSavedConnection(
  kind: string,
  fields: Fields,
  sealed: Fields,
  metadata = false,
): void {
  if (
    Object.keys(fields).some((key) => CONNECTION_SECRETS.has(key)) ||
    Object.keys(sealed).some((key) => !CONNECTION_SECRETS.has(key))
  ) {
    throw new ResourceError('invalid', 'invalid sealed connection fields')
  }
  try {
    if (metadata && !Object.keys(sealed).length) validatePublicConnection(kind, fields)
    else {
      validateConnection(kind, { ...fields, ...sealed }, true)
      for (const value of Object.values(sealed)) {
        if (isPlainObject(value) && !validSource(value)) {
          throw new InvalidConnection(
            'invalid credential reference, expected env, aws-sm or 1password',
          )
        }
      }
    }
  } catch (err) {
    if (err instanceof InvalidConnection) throw new ResourceError('invalid', err.message)
    throw err
  }
}

function checkName(kind: ResourceKind, name: string): void {
  if (!NAME.test(name)) {
    throw new ResourceError(
      'invalid',
      `${NOUN[kind]} name must be 1-63 of a-z 0-9 . _ -, starting with a letter or digit`,
    )
  }
}

function notFound(kind: ResourceKind, name: string): ResourceError {
  return new ResourceError('not_found', `no ${NOUN[kind]} named ${name}`)
}

function malformed(kind: ResourceKind, name: string, field: string): ResourceError {
  return new ResourceError('invalid', `${NOUN[kind]} ${name} has no ${field}`)
}

function stringOf(kind: ResourceKind, name: string, record: Fields, field: string): string {
  const value = record[field]
  if (typeof value !== 'string') throw malformed(kind, name, field)
  return value
}

function fieldsOf(kind: ResourceKind, name: string, record: Fields, field: string): Fields {
  const value = record[field]
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw malformed(kind, name, field)
  }
  return value
}

function templateOf(name: string, record: Fields): Template {
  const description = record.description
  return {
    name,
    description: typeof description === 'string' && description !== '' ? description : null,
    config: fieldsOf(TEMPLATE, name, record, 'config'),
  }
}

/**
 * The store's rules over two small backend parts: plain records and a
 * sealer. Calls run one at a time, so an edit's read and write see no other
 * call between them.
 */
export class RecordResourceStore implements ResourceStore {
  readonly scope: string
  private readonly records: ResourceRecords
  private readonly sealer: Sealer
  private tail: Promise<void> = Promise.resolve()

  constructor(scope: string, records: ResourceRecords, sealer: Sealer) {
    this.scope = scope
    this.records = records
    this.sealer = sealer
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const result = this.tail.then(run)
    this.tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  private async entryRecord(kind: EntryKind, name: string): Promise<Fields> {
    checkName(kind, name)
    const record = await this.records.read(kind, name)
    if (record === null) throw notFound(kind, name)
    return record
  }

  private async openedEntry(
    kind: EntryKind,
    name: string,
    record: Fields,
    metadata: boolean,
  ): Promise<RevealedEntry> {
    const type = stringOf(kind, name, record, 'type')
    const fields = fieldsOf(kind, name, record, 'fields')
    const sealed = await this.sealer.read(kind, name)
    if (kind === 'connection') validateSavedConnection(type, fields, sealed, metadata)
    return { name, type, fields, sealed }
  }

  private async entryOf(kind: EntryKind, name: string): Promise<Entry> {
    const record = await this.entryRecord(kind, name)
    const { type, fields, sealed } = await this.openedEntry(kind, name, record, true)
    return {
      name,
      type,
      fields,
      sealed: Object.keys(sealed).sort(compareCodePoints),
      ...credentialSources(kind, sealed),
      ...(kind === 'connection' && Object.hasOwn(record, 'revision')
        ? { revision: stringOf(kind, name, record, 'revision') }
        : {}),
    }
  }

  private async sortedNames(folder: string): Promise<string[]> {
    return (await this.records.names(folder)).filter((n) => NAME.test(n)).sort(compareCodePoints)
  }

  listEntries(kind: EntryKind): Promise<Entry[]> {
    return this.serial(async () => {
      const out: Entry[] = []
      for (const name of await this.sortedNames(kind)) out.push(await this.entryOf(kind, name))
      return out
    })
  }

  connectionTarget(name: string): Promise<Record<string, string>> {
    return this.serial(async () => {
      const record = await this.entryRecord('connection', name)
      try {
        const type = stringOf('connection', name, record, 'type')
        const urls = providerEndpoints(type, fieldsOf('connection', name, record, 'fields'))
        return { type, ...urls }
      } catch (err) {
        if (err instanceof InvalidConnection) throw new ResourceError('invalid', err.message)
        throw err
      }
    })
  }

  getEntry(kind: EntryKind, name: string): Promise<Entry> {
    return this.serial(() => this.entryOf(kind, name))
  }

  createEntry(kind: EntryKind, input: EntryInput): Promise<Entry> {
    return this.serial(async () => {
      checkName(kind, input.name)
      for (const other of ENTRY_KINDS) {
        if ((await this.records.read(other, input.name)) !== null) {
          throw new ResourceError('conflict', `${input.name} already exists`)
        }
      }
      return this.save(kind, input)
    })
  }

  updateEntry(kind: EntryKind, input: EntryInput): Promise<Entry> {
    return this.serial(async () => {
      const current = await this.entryRecord(kind, input.name)
      checkRevision(kind, current, input.expectedRevision, 'update')
      if (
        kind === 'connection' &&
        (current.type !== input.type || sortedJson(current.fields) !== sortedJson(input.fields))
      ) {
        throw new ResourceError('invalid', 'only connection credentials can change')
      }
      return this.save(kind, input)
    })
  }

  /** Save an entry whose name the caller checked, keeping a sealed value the input leaves out and removing one it gives as null. */
  private async save(kind: EntryKind, input: EntryInput): Promise<Entry> {
    const given = Object.entries(input.sealed ?? {})
    const both = given.find(([key, value]) => value !== null && Object.hasOwn(input.fields, key))
    if (both !== undefined) {
      throw new ResourceError('invalid', `${both[0]} is given both plain and sealed`)
    }
    const kept =
      (await this.records.read(kind, input.name)) === null
        ? {}
        : await this.sealer.read(kind, input.name)
    const values = new Map(Object.entries(kept))
    for (const key of Object.keys(input.fields)) values.delete(key)
    for (const [key, value] of given) {
      if (value === null) values.delete(key)
      else values.set(key, value)
    }
    const sealed: Fields = Object.fromEntries(values)
    if (kind === 'connection') validateSavedConnection(input.type, input.fields, sealed)
    const version = kind === 'connection' ? { revision: uuid7() } : {}
    await this.sealer.write(kind, input.name, sealed)
    try {
      await this.records.write(kind, input.name, {
        ...version,
        name: input.name,
        type: input.type,
        fields: input.fields,
      })
    } catch (e) {
      await this.sealer.write(kind, input.name, kept)
      throw e
    }
    return {
      ...version,
      name: input.name,
      type: input.type,
      fields: input.fields,
      sealed: Object.keys(sealed).sort(compareCodePoints),
      ...credentialSources(kind, sealed),
    }
  }

  deleteEntry(kind: EntryKind, name: string, expectedRevision?: string): Promise<void> {
    return this.serial(async () => {
      const current = await this.entryRecord(kind, name)
      checkRevision(kind, current, expectedRevision, 'deletion')
      await this.sealer.wipe(kind, name)
      await this.records.remove(kind, name)
    })
  }

  revealEntry(kind: EntryKind, name: string): Promise<RevealedEntry> {
    return this.serial(async () => {
      const record = await this.entryRecord(kind, name)
      return this.openedEntry(kind, name, record, false)
    })
  }

  private async policyOf(name: string): Promise<Policy> {
    checkName(POLICY, name)
    const record = await this.records.read(POLICY, name)
    if (record === null) throw notFound(POLICY, name)
    return { name, source: stringOf(POLICY, name, record, 'source') }
  }

  listPolicies(): Promise<Policy[]> {
    return this.serial(async () => {
      const out: Policy[] = []
      for (const name of await this.sortedNames(POLICY)) out.push(await this.policyOf(name))
      return out
    })
  }

  getPolicy(name: string): Promise<Policy> {
    return this.serial(() => this.policyOf(name))
  }

  createPolicy(policy: Policy): Promise<Policy> {
    return this.serial(async () => {
      checkName(POLICY, policy.name)
      if ((await this.records.read(POLICY, policy.name)) !== null) {
        throw new ResourceError('conflict', `${policy.name} already exists`)
      }
      return this.writePolicy(policy)
    })
  }

  updatePolicy(policy: Policy): Promise<Policy> {
    return this.serial(async () => {
      await this.policyOf(policy.name)
      return this.writePolicy(policy)
    })
  }

  private async writePolicy(policy: Policy): Promise<Policy> {
    await this.records.write(POLICY, policy.name, { name: policy.name, source: policy.source })
    return { name: policy.name, source: policy.source }
  }

  deletePolicy(name: string): Promise<void> {
    return this.serial(async () => {
      checkName(POLICY, name)
      if (!(await this.records.remove(POLICY, name))) throw notFound(POLICY, name)
    })
  }

  private async liveTemplate(name: string): Promise<Template> {
    checkName(TEMPLATE, name)
    const record = await this.records.read(TEMPLATE, name)
    if (record === null) throw notFound(TEMPLATE, name)
    return templateOf(name, record)
  }

  private async templates(): Promise<Template[]> {
    const out: Template[] = []
    for (const name of await this.sortedNames(TEMPLATE)) out.push(await this.liveTemplate(name))
    return out
  }

  listTemplates(): Promise<Template[]> {
    return this.serial(() => this.templates())
  }

  getTemplate(name: string): Promise<Template> {
    return this.serial(() => this.liveTemplate(name))
  }

  private async saveTemplate(input: TemplateInput, replace: boolean): Promise<Template> {
    checkName(TEMPLATE, input.name)
    if (!replace && (await this.records.read(TEMPLATE, input.name)) !== null) {
      throw new ResourceError('conflict', `template ${input.name} already exists`)
    }
    const template: Template = {
      name: input.name,
      description:
        input.description === undefined || input.description === '' ? null : input.description,
      config: input.config,
    }
    await this.records.write(TEMPLATE, template.name, { ...template })
    return template
  }

  createTemplate(input: TemplateInput): Promise<Template> {
    return this.serial(() => this.saveTemplate(input, false))
  }

  putTemplate(input: TemplateInput): Promise<Template> {
    return this.serial(() => this.saveTemplate(input, true))
  }

  deleteTemplate(name: string): Promise<void> {
    return this.serial(async () => {
      checkName(TEMPLATE, name)
      if (!(await this.records.remove(TEMPLATE, name))) throw notFound(TEMPLATE, name)
    })
  }
}
