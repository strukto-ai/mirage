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

import { SPECS } from '../../../commands/spec/index.ts'
import { registeredSpec, specOf } from '../../../commands/spec/builtins.ts'
import { flagKwargName } from '../../../commands/spec/constants.ts'
import { FlagView, flagBag, flagOccurrences } from '../../../commands/spec/flag_view.ts'
import { standardRequest } from '../../../commands/spec/standard.ts'
import type { Argument, CommandSpec, FlagValue, Nargs } from '../../../commands/spec/types.ts'
import { PathSpec } from '../../../types.ts'
import type { MountEntry } from '../../mount/mount.ts'
import { optionError, parseFlags } from './flags.ts'
import type { ParsedCommand } from './types.ts'

function options(spec: CommandSpec): Map<string, Argument> {
  return new Map(
    spec.arguments.flatMap((argument) =>
      argument.names.filter((name) => name.startsWith('-')).map((name) => [name, argument]),
    ),
  )
}

/** What an option takes after it. Mirrors Python's `_takes`. */
function takes(argument: Argument): Nargs | 'nothing' {
  return argument.action === 'store_true' || argument.action === 'count'
    ? 'nothing'
    : argument.nargs
}

/**
 * An option and its value as they are typed, null for a value no words spell.
 * Mirrors Python's `_spelled`.
 */
function spelled(
  option: string,
  argument: Argument,
  value: FlagValue,
): (string | PathSpec)[] | null {
  if (value === true) return [option]
  if (value === false) return []
  if (typeof value === 'number') return Array.from({ length: value }, () => option)
  if (value instanceof PathSpec) return [option, value]
  if (typeof value === 'string') {
    if (!argument.attachedOnly) return [option, value]
    return [`${option}${option.startsWith('--') ? '=' : ''}${value}`]
  }
  if (!Array.isArray(value)) return null
  const words: (string | PathSpec)[] = []
  for (const item of value as readonly FlagValue[]) {
    const each = spelled(option, argument, item)
    if (each === null) return null
    words.push(...each)
  }
  return words
}

/**
 * One run of a builtin's name, its options read by the builtin's grammar, as
 * the mount's own command takes it: each option under the name that command
 * declares it by.
 *
 * An option the line did not type (the `-H` a search across mounts labels its
 * files with) is left out where the command declares none. Null where the
 * command lacks an option the line typed, takes something else after it, or
 * would read the same words as other operands. Mirrors Python's `respelled`.
 */
export function respelled(
  cmdName: string,
  spec: CommandSpec,
  flags: Record<string, FlagValue>,
  texts: readonly string[],
  paths: readonly PathSpec[],
  cwd: string,
  beforeProgram?: Record<string, FlagValue>,
): ParsedCommand | null {
  if (beforeProgram !== undefined) {
    // Only the per-run switches come from the prepared search. Its
    // patterns, globs and diagnostic locations are not command words.
    const original = flagBag(beforeProgram)
    for (const key of ['with_filename', 'no_mmap']) {
      if (flags[key] === true) original[key] = true
    }
    flags = original
  }
  const declared = new Map(
    [...options(specOf(cmdName))].map(([name, argument]) => [flagKwargName(name), argument]),
  )
  const own = options(spec)
  const typed = new Set(flagOccurrences(flags).map(([name]) => name))
  const words: (string | PathSpec)[] = []
  const view = new FlagView(flags, specOf(cmdName))
  // Occurrences preserve interleaved options. For path options the tape
  // carries text, so take each classified path from the bag in turn.
  const pathValues = new Map<string, Iterator<PathSpec, undefined>>()
  for (const name of Object.keys(flags)) {
    if (declared.get(name)?.type === 'path') pathValues.set(name, view.asPaths(name).values())
  }
  for (const [name, typedValue] of view.occurrences(...Object.keys(flags))) {
    if (typedValue === false) continue
    const pathsForFlag = pathValues.get(name)
    const value = pathsForFlag === undefined ? typedValue : pathsForFlag.next().value
    if (value === undefined) return null
    const builtin = declared.get(name)
    const option = builtin?.names.find((each) => {
      const argument = own.get(each)
      return (
        argument !== undefined &&
        takes(argument) === takes(builtin) &&
        (argument.type === 'path') === (builtin.type === 'path')
      )
    })
    const argument = option === undefined ? undefined : own.get(option)
    if (option === undefined || argument === undefined) {
      if (typed.has(name)) return null
      continue
    }
    const said = spelled(option, argument, value)
    if (said === null) return null
    words.push(...said)
  }
  const parsed = parseFlags([...words, '--', ...texts, ...paths], spec, cmdName, cwd)
  if (optionError(cmdName, parsed) !== null || !sameOperands(parsed, texts, paths)) return null
  return { ...parsed, paths: [...paths] }
}

/**
 * Whether a parse read these words as its texts and its paths. Mirrors Python's
 * `_same_operands`.
 */
function sameOperands(
  parsed: ParsedCommand,
  texts: readonly string[],
  paths: readonly PathSpec[],
): boolean {
  const words = (some: readonly string[], others: readonly PathSpec[]): string =>
    JSON.stringify([some, others.map((path) => path.virtual)])
  return words(parsed.texts, parsed.paths) === words(texts, paths)
}

/**
 * Classified paths by identity. The parser replaces each literal dash with
 * its stdin sentinel, so count those words. Mirrors Python's `_named_paths`.
 */
function namedPaths(
  paths: readonly (string | PathSpec)[],
  flags: Record<string, FlagValue>,
): [Set<PathSpec>, number] {
  const values = Object.values(flags).flat() as FlagValue[]
  const named = new Set<PathSpec>()
  let dashes = 0
  for (const path of [...paths, ...values]) {
    if (!(path instanceof PathSpec)) continue
    if (path.rawPath === '-') dashes++
    else named.add(path)
  }
  return [named, dashes]
}

/**
 * Whether a line means one thing to the builtin's grammar and to each mount
 * that registers its own: the same words are its paths and its texts, and they
 * are the words the line was admitted with as paths. A mount that lacks an
 * option the line uses refuses it, as it does a line of its own. Mirrors
 * Python's `read_alike`.
 */
export function readAlike(
  cmdName: string,
  parts: readonly (string | PathSpec)[],
  shared: ParsedCommand,
  mounts: Iterable<MountEntry>,
  cwd: string,
): [Uint8Array, number] | boolean {
  const [admitted, dashes] = namedPaths(parts.slice(1), {})
  const opensAdmitted = (parsed: ParsedCommand): boolean => {
    const [named, count] = namedPaths(parsed.paths, parsed.flagKwargs)
    return (
      count === dashes &&
      named.size === admitted.size &&
      [...named].every((path) => admitted.has(path))
    )
  }
  if (!opensAdmitted(shared)) return false
  for (const mount of mounts) {
    const spec = mount.ownGrammar(cmdName)
    if (spec === null) continue
    // A private grammar without a file operand cannot take part in this read.
    if (
      shared.paths.length > 0 &&
      !spec.arguments.some(
        (arg) => arg.type === 'path' && arg.names.some((name) => !name.startsWith('-')),
      )
    )
      return false
    const own = parseFlags(parts.slice(1), spec, cmdName, cwd)
    const refusal = optionError(cmdName, own)
    if (refusal !== null) return refusal
    if (!opensAdmitted(own) || !sameOperands(own, shared.texts, shared.paths)) return false
  }
  return true
}

/**
 * The line as the builtin's grammar reads it, null where it refuses it or asks
 * for its help or version, which no mount answers. Mirrors Python's
 * `shared_reading`.
 */
export function sharedReading(
  cmdName: string,
  parts: readonly (string | PathSpec)[],
  cwd: string,
): ParsedCommand | null {
  const declared = SPECS[cmdName]
  if (declared === undefined) return null
  const spec = registeredSpec(cmdName, declared)
  const argv = parts.slice(1).map((part) => (typeof part === 'string' ? part : part.virtual))
  if (standardRequest(cmdName, spec, argv) !== null) return null
  const parsed = parseFlags(parts.slice(1), spec, cmdName, cwd)
  return optionError(cmdName, parsed) === null ? parsed : null
}
