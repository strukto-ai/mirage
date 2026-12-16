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

import {
  EMPTY,
  OPAQUE,
  RESOURCES_DIR,
  SKILL_SCHEME,
  SKILLS_DIR,
  SUFFIX,
  VALUE,
} from './constants.ts'

const URI = /^([A-Za-z][A-Za-z0-9+.-]*):(\/\/([^/?#]*))?([^?#]*)([?#].*)?$/s
// Characters a name never keeps as written: a slash, which would split it, a
// percent and a tilde, which the names' own escapes use, and control
// characters.
// eslint-disable-next-line no-control-regex
const KEPT_OUT = /[/%~\x00-\x1f\x7f]/g

/** One URI part as a name: empty as `~empty`, a dot segment and every slash, percent, tilde and control character percent-encoded. */
function part(text: string): string {
  if (text === '') return EMPTY
  if (text === '.' || text === '..') return '%2E'.repeat(text.length)
  return text.replace(
    KEPT_OUT,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
  )
}

/**
 * The path a resource takes under the mount, part by part: a skill's
 * `skill://<name>/<file>` under `skills/<name>/`, any other under
 * `resources/<scheme>/<authority>/` and its path; a URI with no `//` keeps
 * the rest as one part under `~opaque`, a query or fragment stays on the last
 * part after `~suffix`. Null for text that is not a URI.
 */
export function segmentsOf(uri: string): string[] | null {
  const found = URI.exec(uri)
  if (found === null) return null
  // The scheme and the path always match, perhaps empty; the `//`, the
  // authority after it and a query or fragment only when the URI has them.
  const [, scheme, slashes, authority = '', path, suffix = ''] = found as unknown as [
    string,
    string,
    string | undefined,
    string | undefined,
    string,
    string | undefined,
  ]
  const skill =
    slashes !== undefined && scheme === SKILL_SCHEME && authority !== '' && path.startsWith('/')
  let named: string[]
  if (slashes === undefined) named = [part(scheme), OPAQUE, part(path)]
  else if (skill) named = [authority, ...path.slice(1).split('/')].map(part)
  else {
    const rest = path.startsWith('/') ? path.slice(1).split('/') : [path]
    named = [scheme, authority, ...(path === '' ? [] : rest)].map(part)
  }
  if (suffix !== '')
    named[named.length - 1] = `${named[named.length - 1] ?? ''}${SUFFIX}${part(suffix)}`
  return [skill ? SKILLS_DIR : RESOURCES_DIR, ...named]
}

/** The text a name spells: each `%XX` escape as its character, the way `part` writes one. */
function text(name: string): string {
  if (name === EMPTY) return ''
  return name.replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  )
}

/**
 * The URI a path under the mount names, the inverse of `segmentsOf`; a
 * trailing `~value` names the bytes of a resource that is also a directory.
 * Null for a path no URI takes, and for a second spelling of one that does
 * (`%61pple.txt` for `apple.txt`), which would reach a file past a check made
 * on its listed path.
 */
export function uriOf(segments: readonly string[]): string | null {
  const parts = segments[segments.length - 1] === VALUE ? segments.slice(0, -1) : [...segments]
  const uri = spelled(parts)
  if (uri === null) return null
  const back = segmentsOf(uri)
  if (back?.length !== parts.length || back.some((name, at) => name !== parts[at])) return null
  return uri
}

function spelled(parts: string[]): string | null {
  if (parts.length < 2) return null
  const [top, ...rest] = parts as [string, string, ...string[]]
  const [last, ...earlier] = [...rest].reverse() as [string, ...string[]]
  const cut = last.indexOf(SUFFIX)
  const named = [...earlier.reverse(), cut === -1 ? last : last.slice(0, cut)]
  const suffix = cut === -1 ? '' : text(last.slice(cut + SUFFIX.length))
  if (top === SKILLS_DIR) {
    const [skill, ...files] = named as [string, ...string[]]
    return `${SKILL_SCHEME}://${text(skill)}/${files.map(text).join('/')}${suffix}`
  }
  if (top !== RESOURCES_DIR || named.length < 2) return null
  const [scheme, authority, ...path] = named as [string, string, ...string[]]
  if (authority === OPAQUE) return `${text(scheme)}:${path.map(text).join('/')}${suffix}`
  return `${text(scheme)}://${text(authority)}${path.map((name) => `/${text(name)}`).join('')}${suffix}`
}
