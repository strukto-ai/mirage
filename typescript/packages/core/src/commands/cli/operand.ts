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

import { fsStrerror, isEnotdir, isMissingPath } from '../../errors/fs.ts'
import { posixPhrase } from '../../errors/posix.ts'
import type { JsonValue, PathSpec } from '../../types.ts'
import type { Files } from '../../workspace/files.ts'
import { flagKwargName } from '../spec/constants.ts'
import type { FlagView } from '../spec/flag_view.ts'
import type { FlagInput, FlagKind } from './types.ts'
import { lossyText } from '../../shell/bytes.ts'

/** The command's first operand, refused when absent or empty. */
export function firstText(texts: readonly string[], label: string): string {
  const value = texts[0]
  if (value === undefined || value === '') throw new Error(`${label} is required`)
  return value
}

/** Refuse a number too large for a double, which JSON.parse reads as Infinity, and a whole number past the largest safe integer, which it rounds. */
function finite(_key: string, value: unknown): unknown {
  if (typeof value === 'number' && !Number.isFinite(value)) throw new RangeError('not finite')
  if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
    throw new RangeError('past the largest safe integer')
  }
  return value
}

/**
 * The one JSON object a leaf takes as its operand; `{}` without one. Throws
 * an Error whose message is the reason alone: more than one operand, invalid
 * JSON, or JSON that is not an object.
 */
export function jsonObject(texts: readonly string[]): Record<string, JsonValue> {
  if (texts.length > 1) throw new Error('takes one JSON object')
  const value = texts.length > 0 ? jsonValue(texts[0] ?? '') : {}
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('JSON must be an object')
  }
  return value
}

/** Read one JSON text under the rules `finite` sets; throws `invalid JSON`, whatever the parser's reason. */
function jsonValue(text: string): JsonValue {
  try {
    return JSON.parse(lossyText(text), finite) as JsonValue
  } catch {
    // The parser's own wording differs by host, so neither host prints it.
    throw new Error('invalid JSON')
  }
}

/**
 * One option value as the JSON value its kind reads it as: a number refused
 * when not finite, or whole past the largest safe integer. JSON holds text, so
 * a byte that is not UTF-8 is U+FFFD there.
 */
function flagValue(kind: FlagKind, text: string): JsonValue {
  if (kind === 'json') return jsonValue(text)
  if (kind === 'bool') return text === 'true'
  if (kind !== 'int' && kind !== 'float') return lossyText(text)
  const value = Number(text)
  if (!Number.isFinite(value)) throw new Error(`${text} is not a finite number`)
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
    throw new Error(`${text} is past the largest safe integer`)
  }
  return value
}

/**
 * The object a flag-mode leaf's options describe, keyed as its schema spells
 * each property; an option left out sets nothing. A boolean is true by its
 * option and false by its `--no-` option, the last one typed winning, or reads
 * `true` or `false` where it has no `--no-` option; a repeated option is a
 * list, but typed once it sends its value alone where its schema also takes
 * one value, and its `--no-` option alone sends it empty. Throws an Error
 * whose message is the reason alone: an operand, a required boolean or list
 * given neither way, or a value its kind cannot read.
 */
export function flagObject(
  inputs: readonly FlagInput[],
  flags: FlagView,
  texts: readonly string[],
): Record<string, JsonValue> {
  if (texts.length > 0) throw new Error(`unrecognized arguments: ${texts.join(' ')}`)
  // No prototype, so a property named `__proto__` is an own key, as JSON.parse makes it.
  const args = Object.create(null) as Record<string, JsonValue>
  for (const flag of inputs) {
    const dest = flagKwargName(flag.option)
    if (flag.kind === 'file') {
      const paths = flags.asPaths(dest).map((path) => path.virtual)
      if (paths.length > 0) args[flag.key] = flag.many ? paths : (paths[paths.length - 1] ?? '')
      continue
    }
    if (flag.negation !== null && !flag.many) {
      const typed = flags.occurrences(dest, flagKwargName(flag.negation))
      const last = typed[typed.length - 1]
      if (last !== undefined) {
        args[flag.key] = last[0] === dest
      } else if (flag.required) {
        throw new Error(`option '${flag.option}' or '${flag.negation}' is required`)
      }
      continue
    }
    const words = flags.asList(dest)
    if (words.length === 0) {
      if (flag.negation === null) continue
      if (flags.asBool(flagKwargName(flag.negation))) args[flag.key] = []
      else if (flag.required) {
        throw new Error(`option '${flag.option}' or '${flag.negation}' is required`)
      }
      continue
    }
    let values: JsonValue[]
    try {
      values = words.map((word) => flagValue(flag.kind, word))
    } catch (error) {
      throw new Error(`${flag.option}: ${(error as Error).message}`)
    }
    const emptied = flag.negation !== null && flags.asBool(flagKwargName(flag.negation))
    const listed = flag.many && !(flag.bareWhenOne && values.length === 1 && !emptied)
    args[flag.key] = listed ? values : (values[values.length - 1] ?? null)
  }
  return args
}

/**
 * Read the workspace file a flag names. An account CLI has no mount of its
 * own, so a file on its line is an unrelated workspace file, read through the
 * session's files.
 */
export async function readOperand(
  vfs: Files | undefined,
  path: PathSpec,
  flag: string,
  label = 'read',
): Promise<Uint8Array> {
  if (vfs === undefined) throw new Error(`${flag} needs a workspace to read files from`)
  try {
    return await vfs.read(path)
  } catch (err) {
    if (isMissingPath(err) || isEnotdir(err)) {
      throw new Error(`${label} ${path.virtual}: ${fsStrerror(err) ?? posixPhrase('ENOENT')}`)
    }
    throw err
  }
}

/**
 * Create a directory and every missing directory above it.
 *
 * Written out rather than delegated to `mkdir -p` because the parents flag is
 * a per-backend capability: the ops factory only wires `parents: true` for
 * backends that declare it, so a plain `mkdir` of `a/b` fails on the rest.
 */
export async function ensureDir(vfs: Files, path: PathSpec): Promise<void> {
  const missing: PathSpec[] = []
  let current = path
  while (current.virtual !== '/') {
    try {
      await vfs.stat(current)
      break
    } catch (err) {
      if (!isMissingPath(err)) throw err
      missing.push(current)
      current = current.parent
    }
  }
  for (const target of missing.reverse()) {
    try {
      await vfs.mkdir(target)
    } catch (err) {
      // A parallel download fans out over files that share parents, so two
      // workers can read the same parent as missing and then both create
      // it. EEXIST here says the directory is present, which is what the
      // caller asked for; rethrowing would fail the whole Promise.all over
      // a race that already succeeded.
      if ((err as { code?: unknown }).code !== 'EEXIST') throw err
    }
  }
}
