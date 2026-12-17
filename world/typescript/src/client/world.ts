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

import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { TABLE_SUFFIX } from '../engine/fixture.ts'
import type { JsonValue } from '../engine/types.ts'

type Tables = Record<string, JsonValue[]>
type Files = Record<string, Uint8Array>

/** Initial state for one account. File paths are relative to the data root. */
export class Data {
  readonly tables: Tables
  readonly files: Files

  constructor({ tables = {}, files = {} }: { tables?: Tables; files?: Files } = {}) {
    this.tables = tables
    this.files = files
  }

  /** Encode file bytes once at the boundary with the simulator. */
  document(): WorldDocument {
    const files = Object.entries(this.files).map(
      ([name, bytes]) => [name, Buffer.from(bytes).toString('base64')] as const,
    )
    return { tables: this.tables, files: Object.fromEntries(files) }
  }
}

/** A storage backend returns raw files, keyed by paths relative to the selected root. */
export interface Connector {
  read(root: string): Promise<Files>
  /** Optional for named lookups. Return child names in benchmark order. */
  keys?(root: string): Promise<readonly string[]>
}

function localFolder(root: string): string {
  if (root.includes('://')) throw new Error('remote datasets need an explicit connector')
  return root || '.'
}

export class LocalFiles implements Connector {
  async keys(root: string): Promise<string[]> {
    const folder = localFolder(root)
    const names: Buffer[] = []
    for (const entry of await readdir(folder, { withFileTypes: true, encoding: 'buffer' })) {
      if (
        entry.isDirectory() ||
        (entry.isSymbolicLink() && (await stat(join(folder, entry.name.toString()))).isDirectory())
      ) {
        names.push(entry.name)
      }
    }
    return names.sort(Buffer.compare).map((name) => name.toString())
  }

  async read(root: string): Promise<Files> {
    return filesIn(localFolder(root))
  }
}

export function relativePath(path: string): string {
  if (
    path.includes('\\') ||
    path.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    throw new Error('expected a relative dataset path')
  }
  return path
}

/** A lazy dataset. Index by position or relative name to select a subset. */
export class Dataset {
  readonly connector: Connector
  private path: readonly (string | number)[] = []
  private listings = new Map<string, Promise<readonly string[]>>()

  constructor(
    readonly root: string,
    options: { connector?: Connector } = {},
  ) {
    this.connector = options.connector ?? new LocalFiles()
  }

  /** Choose a relative name or zero-based position. Negative positions count from the end. */
  get(key: string | number): Dataset {
    if (typeof key === 'string') relativePath(key)
    else if (!Number.isSafeInteger(key))
      throw new TypeError('dataset keys must be strings or integers')
    const child = new Dataset(this.root, { connector: this.connector })
    child.path = [...this.path, key]
    child.listings = this.listings
    return child
  }

  private async resolve(root: string, index: number): Promise<string> {
    if (!this.connector.keys)
      throw new TypeError('integer indexing requires a connector with keys(root)')
    let listing = this.listings.get(root)
    if (!listing) {
      listing = this.connector
        .keys(root)
        .then((names) => [...names])
        .catch((error: unknown) => {
          this.listings.delete(root)
          throw error
        })
      this.listings.set(root, listing)
    }
    const names = await listing
    const key = names.at(index)
    if (key === undefined)
      throw new RangeError(
        'dataset index ' + String(index) + ' out of range for ' + String(names.length) + ' entries',
      )
    return relativePath(key)
  }

  /** Decode top-level JSONL tables and keep other files as bytes. */
  async load(): Promise<Data> {
    let root = this.root
    for (const key of this.path) {
      const name = typeof key === 'string' ? key : await this.resolve(root, key)
      root += (!root || root.endsWith('/') ? '' : '/') + name
    }
    const tables: [string, JsonValue[]][] = []
    const files: [string, Uint8Array][] = []
    for (const [name, bytes] of Object.entries(await this.connector.read(root))) {
      if (!name.includes('/') && name.endsWith(TABLE_SUFFIX)) {
        tables.push([name.slice(0, -TABLE_SUFFIX.length), tableRows(name, bytes)])
      } else files.push([name, bytes])
    }
    return new Data({ tables: Object.fromEntries(tables), files: Object.fromEntries(files) })
  }
}

export type Seed = string | Tables | Data | Dataset
export type ServiceData = Seed | { accounts: Record<string, Seed> }

export function hasAccounts(data: ServiceData): data is { accounts: Record<string, Seed> } {
  return (
    typeof data === 'object' &&
    data !== null &&
    'accounts' in data &&
    Object.hasOwn(data, 'accounts') &&
    !Array.isArray(data.accounts)
  )
}

export async function serviceDocument(data: ServiceData): Promise<JsonValue> {
  if (!hasAccounts(data)) return documentOf(data)
  if (Object.keys(data).length !== 1 || !Object.keys(data.accounts).length) {
    throw new Error('accounts must be a nonempty map without sibling tables')
  }
  const entries = await Promise.all(
    Object.entries(data.accounts).map(
      async ([name, seed]) => [name, await documentOf(seed)] as const,
    ),
  )
  return { accounts: Object.fromEntries(entries) }
}

/** A world as a reset carries it: its tables, and the files beside them in base64. */
type WorldDocument = { tables: Record<string, JsonValue[]>; files: Record<string, string> }

// A table's rows, one JSON value a line.
function tableRows(path: string, bytes: Uint8Array): JsonValue[] {
  const rows: JsonValue[] = []
  const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\n')
  for (const [at, line] of lines.entries()) {
    if (line.trim() === '') continue
    try {
      rows.push(JSON.parse(line) as JsonValue)
    } catch (err: unknown) {
      throw new Error(`world file ${path} line ${String(at + 1)} is not JSON: ${String(err)}`)
    }
  }
  return rows
}

// The world in the folder `dir`: its top-level `.jsonl` files are its tables,
// and every other file in it goes beside them by its path inside the folder.
// A folder a link names is read as if it sat there; a link back into a folder
// being read is refused. Built from entries, so a table or file named
// `__proto__` is a key like any other rather than the object's prototype.
async function filesIn(dir: string): Promise<Files> {
  const files: [string, Uint8Array][] = []
  const walk = async (folder: string, prefix: string, above: string[]): Promise<void> => {
    const real = await realpath(folder)
    if (above.includes(real)) throw new Error(`world folder ${folder} links back into ${real}`)
    for (const name of (await readdir(folder)).sort()) {
      const path = join(folder, name)
      const inside = prefix === '' ? name : `${prefix}/${name}`
      if ((await stat(path)).isDirectory()) await walk(path, inside, [...above, real])
      else files.push([inside, await readFile(path)])
    }
  }
  await walk(dir, '', [])
  return Object.fromEntries(files)
}

/** Resolve each source when its world starts. Resets reuse this document. */
export async function documentOf(seed: Seed): Promise<WorldDocument> {
  if (typeof seed === 'string') seed = new Dataset(seed)
  if (seed instanceof Dataset) seed = await seed.load()
  if (seed instanceof Data) return seed.document()
  return new Data({ tables: seed }).document()
}
