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

/** A world as a reset carries it: its tables, and the files beside them in base64. */
type WorldDocument = { tables: Record<string, JsonValue[]>; files: Record<string, string> }

// A table's rows, one JSON value a line.
async function tableRows(path: string): Promise<JsonValue[]> {
  const rows: JsonValue[] = []
  const lines = (await readFile(path, 'utf8')).split('\n')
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
async function readWorld(dir: string): Promise<WorldDocument> {
  const tables: [string, JsonValue[]][] = []
  const files: [string, string][] = []
  const walk = async (folder: string, prefix: string, above: string[]): Promise<void> => {
    const real = await realpath(folder)
    if (above.includes(real)) throw new Error(`world folder ${folder} links back into ${real}`)
    for (const name of (await readdir(folder)).sort()) {
      const path = join(folder, name)
      const inside = prefix === '' ? name : `${prefix}/${name}`
      if ((await stat(path)).isDirectory()) await walk(path, inside, [...above, real])
      else if (prefix === '' && name.endsWith(TABLE_SUFFIX)) {
        tables.push([name.slice(0, -TABLE_SUFFIX.length), await tableRows(path)])
      } else files.push([inside, (await readFile(path)).toString('base64')])
    }
  }
  await walk(dir, '', [])
  return { tables: Object.fromEntries(tables), files: Object.fromEntries(files) }
}

/**
 * The world a reset carries for `world`: the folder it names read whole, or
 * rows given as they are, with no files beside them.
 */
export async function documentOf(
  world: string | Record<string, JsonValue[]>,
): Promise<WorldDocument> {
  return typeof world === 'string' ? await readWorld(world) : { tables: world, files: {} }
}
