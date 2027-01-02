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

import { byteLength, pathSafeName, sanitizeName, truncateBytes } from './sanitize.ts'
import { NAME_MAX_BYTES } from './constants.ts'
import { rstripChars } from '../stdlib/str.ts'

export const SEPARATOR = '__'

/**
 * Join an already-transformed label to its id inside NAME_MAX.
 *
 * The id and the suffix are what make the name *address* something, so they
 * are spent first and never trimmed; the label takes whatever of the 255
 * bytes is left. Trimming the id instead would leave a name that no longer
 * resolves.
 *
 * Budgets in bytes, not characters: `sanitizeName` caps at 100 characters and
 * `pathSafeName` does not cap at all, so a CJK display name reached 621 bytes
 * against a 255-byte NAME_MAX and the filesystem refused the name outright.
 *
 * The caller chooses how to sanitize or escape the display name.
 */
export function fitIdName(label: string, resourceId: string, suffix = ''): string {
  const budget = NAME_MAX_BYTES - (SEPARATOR.length + byteLength(resourceId) + byteLength(suffix))
  const fitted = byteLength(label) > budget ? rstripChars(truncateBytes(label, budget), '_') : label
  return `${fitted}${SEPARATOR}${resourceId}${suffix}`
}

/**
 * Name a file blob `<stem>__<id>.<ext>` after its first non-empty name.
 *
 * An empty name is a missing one, so the next candidate answers for it, and a
 * blob with none is `file`. The extension is what follows the last dot only
 * when both sides of that dot hold something and it holds no `/`: `photo.`,
 * `.bashrc` and `1.2/notes` keep their whole spelling as the stem. The stem
 * goes through `pathSafeName` and is the only part trimmed to fit NAME_MAX --
 * the id and extension are what make the name resolve, so they are spent
 * first.
 */
export function fileIdName(resourceId: string, ...names: (string | undefined)[]): string {
  const name = names.find((n) => n !== undefined && n !== '') ?? 'file'
  const dot = name.lastIndexOf('.')
  const ext = name.slice(dot + 1)
  if (dot > 0 && ext !== '' && !ext.includes('/')) {
    return fitIdName(pathSafeName(name.slice(0, dot)), resourceId, `.${ext}`)
  }
  return fitIdName(pathSafeName(name), resourceId)
}

/**
 * Build a `<name>__<id>` segment for VFS paths.
 *
 * Used by mounts that encode resource IDs in filenames for reverse lookups
 * (Discord and Slack). By default applies the
 * full `sanitizeName` transform; set `pathSafe` to preserve the original
 * spelling and only escape the path separator. Discord and Slack use
 * `pathSafe` so display names stay readable.
 *
 * Pass `suffix` here rather than concatenating an extension afterwards, so it
 * is counted against the NAME_MAX budget instead of pushing the name past it.
 */
export function makeIdName(
  displayName: string,
  resourceId: string,
  pathSafe = false,
  suffix = '',
): string {
  const transform = pathSafe ? pathSafeName : sanitizeName
  return fitIdName(transform(displayName), resourceId, suffix)
}

/**
 * A name in lower-case words joined by dashes: camelCase and acronyms split
 * (`listPRsByID` reads `list-prs-by-id`), every run of other characters one
 * dash, none at either end. Mirrors Python's `slug`.
 */
export function slug(text: string): string {
  return text
    .replace(/(?<=[a-z0-9])(?=[A-Z])/g, '-')
    .replace(/(?<=[A-Z])(?=[A-Z][a-z]{2})/g, '-')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
}

/** Names, no two alike. */
export class UniqueNames {
  private readonly counts = new Map<string, number>()

  /**
   * @param taken - the names in use, to which each one given is added.
   * @param joint - what goes between a name and its number.
   */
  constructor(
    private readonly taken: Set<string>,
    private readonly joint: string,
  ) {}

  /** `name`, or where another has it, `stem` and the first number that none has. */
  give(name: string, stem = name): string {
    let count = this.counts.get(stem) ?? 1
    let given = name
    while (this.taken.has(given)) given = `${stem}${this.joint}${String((count += 1))}`
    this.counts.set(stem, count)
    this.taken.add(given)
    return given
  }
}

/**
 * The subcommand an MCP tool becomes: its name as `slug` spells it, as an
 * OpenAPI operation's (`listObservations` reads `list-observations`); a name
 * with no such word keeps its spelling, underscores read as dashes. Mirrors
 * Python's `command_word`.
 */
export function commandWord(name: string): string {
  return slug(name) || name.replaceAll('_', '-')
}
