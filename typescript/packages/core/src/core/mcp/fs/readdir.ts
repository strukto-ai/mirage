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

import type { MCPAccessor } from '../../../accessor/mcp.ts'
import { enoent, enotdir } from '../../../errors/fs.ts'
import { FileStat, FileType, type PathSpec } from '../../../types.ts'
import { contentTypeForPath } from '../../../utils/filetype.ts'
import { VALUE } from '../constants.ts'
import { segmentsOf } from '../names.ts'

/**
 * A path's names under the mount, after `base`, the names the mount's root
 * stands for: none for the whole server, `skills` for its skills alone.
 */
export function partsOf(path: PathSpec, base: readonly string[] = []): string[] {
  return [...base, ...path.mountPath.split('/').filter((part) => part !== '')]
}

function listed(
  files: Map<string, [string[], string, number | null]>,
  uri: string,
  size: number | null,
): void {
  const named = segmentsOf(uri)
  if (named === null) return
  const key = JSON.stringify(named)
  const known = files.get(key)
  if ((known?.[2] ?? null) === null) files.set(key, [named, uri, size])
}

/** Every row under the mount, keyed by its names as JSON, with those names. */
type Rows = Map<string, [string[], FileStat]>

/**
 * Every path the server's resources make under the mount, keyed by its names
 * (as JSON): each resource a file, sized as the listing says, under every
 * directory above it; a resource that is also a directory keeps its bytes in
 * `~value` inside it. A URI no name can carry is left out. A server with the
 * skills extension adds every file its skills' manifests name, or a skill's
 * SKILL.md where the manifest is dynamic.
 */
export async function rowsOf(accessor: MCPAccessor): Promise<Rows> {
  const [resources, skills] = await Promise.all([accessor.listResources(), accessor.listSkills()])
  const files = new Map<string, [string[], string, number | null]>()
  for (const resource of resources) listed(files, resource.uri, resource.size ?? null)
  for (const skill of skills) {
    const manifest = Array.isArray(skill.resources) ? skill.resources : [{ uri: skill.uri }]
    for (const file of manifest) listed(files, file.uri, file.size ?? null)
  }
  const rows: Rows = new Map()
  for (const [named] of files.values()) {
    for (let end = 1; end < named.length; end += 1) {
      const dir = named.slice(0, end)
      rows.set(JSON.stringify(dir), [
        dir,
        new FileStat({ name: dir[dir.length - 1] ?? '', type: FileType.DIRECTORY }),
      ])
    }
  }
  for (const [named, uri, size] of files.values()) {
    const key = rows.has(JSON.stringify(named)) ? [...named, VALUE] : named
    const name = key[key.length - 1] ?? ''
    rows.set(JSON.stringify(key), [
      key,
      new FileStat({
        name,
        type: FileType.FILE,
        size,
        content: contentTypeForPath(name),
        extra: { uri },
      }),
    ])
  }
  return rows
}

/** Why no row lies at a path: ENOTDIR when a resource lies above it, else ENOENT. */
export function absent(rows: Rows, parts: readonly string[], path: PathSpec): Error {
  for (let end = 1; end < parts.length; end += 1) {
    const above = rows.get(JSON.stringify(parts.slice(0, end)))
    if (above !== undefined && above[1].type !== FileType.DIRECTORY) return enotdir(path)
  }
  return enoent(path)
}

/**
 * A directory's entries, by name: the whole server's root holds `resources`
 * and `skills` when the server lists any; `base` names the mount's root.
 * Throws ENOENT when no resource lies under the path, ENOTDIR when the path
 * is a resource or lies under one.
 */
export async function readdir(
  accessor: MCPAccessor,
  path: PathSpec,
  base: readonly string[] = [],
): Promise<FileStat[]> {
  const parts = partsOf(path, base)
  const rows = await rowsOf(accessor)
  if (parts.length > base.length) {
    const row = rows.get(JSON.stringify(parts))
    if (row === undefined) throw absent(rows, parts, path)
    if (row[1].type !== FileType.DIRECTORY) throw enotdir(path)
  }
  return [...rows.values()]
    .filter(
      ([named]) =>
        named.length === parts.length + 1 && parts.every((part, index) => named[index] === part),
    )
    .map(([, row]) => row)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}
