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

import { type CpFlags, cpFlags } from './types.ts'
import { DEFAULT_BACKUP_SUFFIX } from '../../utils/constants.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { matchWord } from '../../../spec/word_choice.ts'
import {
  UPDATE_MODES,
  PRESERVE_ATTRS,
  ALL_KEEP,
  DEFAULT_KEEP,
  NO_SELINUX,
  SPARSE_MODES,
  REFLINK_MODES,
  CONTEXT_IGNORED,
  LOOP_CHECKED,
  DEREF_OPTIONS,
} from './constants.ts'
import { wordRefusalError, usageHint } from '../../../spec/usage.ts'
import { PathSpec, type CopyDeref } from '../../../../types.ts'
import { UsageError } from '../../../errors.ts'
import type { ParsedFlagValue } from '../../../spec/types.ts'
import type { Context } from '../../../types.ts'
import { specOf } from '../../../spec/builtins.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import { backupControl } from '../../utils/backup.ts'

// Resolve -u/--update[=UPDATE] to a GNU update mode.
export function updateMode(cmdName: string, fl: FlagView): string | null {
  const value: unknown = fl.raw('update')
  if (value === undefined || value === false) return null
  if (value === true) return 'older'
  const shown = typeof value === 'string' ? value : ''
  const match = matchWord(shown, UPDATE_MODES)
  if (match.matched) return match.word
  throw wordRefusalError(cmdName, '--update', shown, UPDATE_MODES, 1, match.kind)
}

// The --suffix value, an empty one reading as absent: GNU 9.7
// `cp --backup --suffix= f g` writes the default `g~`, not a backup whose
// name is the original's. Python's twin is cp.suffix_flag.
export function suffixFlag(fl: FlagView): string | null {
  const value = fl.asStr('suffix')
  return value === undefined || value === '' ? null : value
}

// The raw -b/--backup value, absent shapes reading as undefined. The parser
// lands both spellings on the canonical `backup` dest, so the key already
// carries GNU's last-occurrence-wins value.
export function backupRaw(fl: FlagView): string | boolean | undefined {
  const value: unknown = fl.raw('backup')
  if (typeof value === 'string' || typeof value === 'boolean') return value
  return undefined
}

// -t arrives as the PathSpec of the word that spelled it. Mirrors Python.
export function targetFlags(cmdName: string, fl: FlagView): [PathSpec | null, boolean] {
  const raw: unknown = fl.raw('target_directory')
  const targetDir = raw instanceof PathSpec ? raw : null
  const noTarget = fl.asBool('no_target_directory')
  if (targetDir !== null && noTarget) {
    throw new UsageError(
      `${cmdName}: cannot combine --target-directory (-t) and --no-target-directory (-T)`,
      1,
    )
  }
  return [targetDir, noTarget]
}

// Parse the cp flag bag once into a frozen struct. -f/-i are accepted
// no-ops (non-interactive control plane: overwrite always proceeds unless
// -n/--update say otherwise), and --strip-trailing-slashes is a no-op
// because PathSpec already normalizes trailing slashes.
// The attributes one --preserve or --no-preserve value names, comma-separated,
// each word or a prefix of one; and whether it names `context` itself, which
// `all` does not. Mirrors Python's `_attr_words`.
function attrWords(option: string, text: string): [Set<string>, boolean] {
  const named = new Set<string>()
  let context = false
  for (const word of text.split(',')) {
    const match = matchWord(word, PRESERVE_ATTRS)
    if (!match.matched) throw wordRefusalError('cp', option, word, PRESERVE_ATTRS, 1, match.kind)
    if (match.word === 'all') for (const kept of ALL_KEEP) named.add(kept)
    else {
      named.add(match.word)
      context ||= match.word === 'context'
    }
  }
  return [named, context]
}

/**
 * What -p, -a, --preserve and --no-preserve keep, read in the order typed, a
 * later one adding to or taking from what the earlier ones kept. A security
 * context named outright is refused, as it is without SELinux, unless
 * a later option drops it; one -a or `all` keeps is left out quietly. Hard
 * links (`links`) have nothing to keep here. Mirrors Python's `preserved`.
 */
export function preserved(fl: FlagView): ReadonlySet<string> {
  const kept = new Set<string>()
  let required = false
  for (const [name, value] of fl.occurrences('p', 'archive', 'preserve', 'no_preserve')) {
    if (value === false) continue
    if (name === 'archive') for (const word of ALL_KEEP) kept.add(word)
    else if (name === 'p' || value === true) for (const word of DEFAULT_KEEP) kept.add(word)
    else if (name === 'preserve') {
      const [named, context] = attrWords('--preserve', String(value))
      for (const word of named) kept.add(word)
      required ||= context
    } else {
      const [named] = attrWords('--no-preserve', String(value))
      for (const word of named) kept.delete(word)
      required &&= !named.has('context')
    }
  }
  if (required) throw new UsageError(NO_SELINUX, 1)
  return kept
}

/**
 * Whether a --no-preserve named the mode, so a new copy takes the default mode
 * under the umask rather than its source's (GNU). Mirrors Python's
 * `mode_dropped`.
 */
export function modeDropped(fl: FlagView): boolean {
  return fl
    .occurrences('no_preserve')
    .some(
      ([, value]) => typeof value === 'string' && attrWords('--no-preserve', value)[0].has('mode'),
    )
}

/**
 * What cp's option loop checks, read in the order typed: the update mode, the
 * sparse and reflink words, and the warning each `--context=CTX` earns on the
 * way. `occurrences` are the options in LOOP_CHECKED, in the order typed.
 *
 * cp refuses a word as it reads it, so the first one typed is the one
 * reported, after the warnings typed before it: an `--update`, `--sparse` or
 * `--reflink` word, an attribute `--preserve` or `--no-preserve` names, or a
 * second `-t`. A bare `--reflink` is `always`; `-Z` and a bare `--context`
 * ask for the default context, which changes nothing without SELinux. Mirrors
 * Python's `_typed_modes`.
 */
function typedModes(
  occurrences: readonly [string, ParsedFlagValue][],
): [string | null, string, string, string[]] {
  let update: string | null = null
  const words = { sparse: 'auto', reflink: 'auto' }
  const choices = { sparse: SPARSE_MODES, reflink: REFLINK_MODES }
  const warnings: string[] = []
  let targets = 0
  for (const [name, value] of occurrences) {
    if (value === false) continue
    try {
      if (name === 'context') {
        if (typeof value === 'string') warnings.push(CONTEXT_IGNORED)
      } else if (name === 'target_directory') {
        targets += 1
        if (targets > 1) throw new UsageError('cp: multiple target directories specified', 1)
      } else if (name === 'preserve' || name === 'no_preserve') {
        if (value !== true) attrWords(`--${name.replace('_', '-')}`, String(value))
      } else if (name === 'update') {
        if (typeof value !== 'string') {
          update = 'older'
          continue
        }
        const match = matchWord(value, UPDATE_MODES)
        if (!match.matched) {
          throw wordRefusalError('cp', '--update', value, UPDATE_MODES, 1, match.kind)
        }
        update = match.word
      } else if (name === 'sparse' || name === 'reflink') {
        if (typeof value !== 'string') {
          words[name] = 'always'
          continue
        }
        const allowed = choices[name]
        const match = matchWord(value, allowed)
        if (!match.matched) {
          throw wordRefusalError('cp', `--${name}`, value, allowed, 1, match.kind)
        }
        words[name] = match.word
      }
    } catch (refused) {
      if (!(refused instanceof UsageError)) throw refused
      throw after(warnings, refused)
    }
  }
  return [update, words.sparse, words.reflink, warnings]
}

/**
 * What cp refuses or warns of among the options typed before a refused word:
 * its stderr and exit status, or null when nothing before the word is refused
 * or warned of. `refusals` are the parser's, each as how many tape entries it
 * read before it and the line getopt printed for it; cp's loop stops at the
 * first.
 *
 * GNU cp checks each word as its getopt loop takes it and warns of an ignored
 * `--context` there, and the loop stops at the first word getopt refuses, so
 * `cp --reflink=bogus --nope a b` refuses the word, and `cp --context=x
 * --nope a b` warns before getopt's line. What cp checks once the loop is done
 * (`--backup`'s word, an SELinux context to preserve) is never reached.
 * Mirrors loop_refusal in cp.py.
 */
export function loopRefusal(
  ctx: Context,
  refusals: readonly (readonly [number, string])[],
): [Uint8Array, number] | null {
  const [read, line] = refusals[0] ?? [0, '']
  const fl = new FlagView(ctx.flags, specOf('cp'))
  let modes: [string | null, string, string, string[]]
  try {
    modes = typedModes(fl.occurrencesBefore(read, ...LOOP_CHECKED))
  } catch (refused) {
    if (!(refused instanceof UsageError)) throw refused
    return [encodeText(`${refused.message}\n`), refused.exitCode]
  }
  const warnings = modes[3]
  if (warnings.length === 0) return null
  return [encodeText(`${[...warnings, line, usageHint('cp')].join('\n')}\n`), 1]
}

// A refusal with the warnings the options earned ahead of it. Mirrors
// Python's `after`.
export function after(warnings: readonly string[], refused: UsageError): UsageError {
  if (warnings.length === 0) return refused
  return new UsageError([...warnings, refused.message].join('\n'), refused.exitCode)
}

export function parseFlags(fl: FlagView): CpFlags {
  const [update, sparse, reflink, warnings] = typedModes(fl.occurrences(...LOOP_CHECKED))
  try {
    return checkedFlags(fl, update, sparse, reflink, warnings)
  } catch (refused) {
    if (!(refused instanceof UsageError)) throw refused
    throw after(warnings, refused)
  }
}

// The flags once every word is read: what cp refuses of the options
// together, in its order, then the struct. Mirrors Python's `_checked_flags`.
function checkedFlags(
  fl: FlagView,
  update: string | null,
  sparse: string,
  reflink: string,
  warnings: readonly string[],
): CpFlags {
  if (fl.asBool('link') && fl.asBool('symbolic_link')) {
    throw new UsageError(`cp: cannot make both hard and symbolic links\n${usageHint('cp')}`, 1)
  }
  const suffix = suffixFlag(fl)
  // A backup type cp cannot read is refused after the options that cannot
  // go together, so its refusal waits for those.
  let badBackup: UsageError | null = null
  let control: string | null = null
  try {
    control = backupControl('cp', backupRaw(fl), suffix)
  } catch (refused) {
    if (!(refused instanceof UsageError)) throw refused
    badBackup = refused
  }
  // -i and -n set one answer, so the later of the two wins.
  const asking = fl.typedOrder('interactive', 'no_clobber').at(-1)
  const noClobber = asking === 'no_clobber'
  if (control !== null && control !== 'none' && (noClobber || update === 'none-fail')) {
    throw new UsageError(
      `cp: --backup is mutually exclusive with -n or --update=none-fail\n${usageHint('cp')}`,
      1,
    )
  }
  if (reflink === 'always' && sparse !== 'auto') {
    throw new UsageError(`cp: --reflink can be used only with --sparse=auto\n${usageHint('cp')}`, 1)
  }
  if (badBackup !== null) throw badBackup
  const [targetDir, noTargetDir] = targetFlags('cp', fl)
  const recursive = fl.asBool('recursive') || fl.asBool('archive')
  const last = fl.typedOrder(...Object.keys(DEREF_OPTIONS)).at(-1)
  // With no link option a recursive copy copies links as links and any other
  // copy follows them (GNU cp 9.7 with none of -H, -L, -P, -d).
  const dereference: CopyDeref =
    last !== undefined ? (DEREF_OPTIONS[last] ?? 'always') : recursive ? 'never' : 'always'
  return cpFlags({
    recursive,
    noClobber,
    interactive: asking === 'interactive',
    verbose: fl.asBool('verbose') || fl.asBool('debug'),
    debug: fl.asBool('debug'),
    update,
    backup: control,
    suffix: suffix ?? DEFAULT_BACKUP_SUFFIX,
    targetDir,
    noTargetDir,
    dereference,
    preserve: preserved(fl),
    defaultMode: !preserved(fl).has('mode') && modeDropped(fl),
    parents: fl.asBool('parents'),
    link: fl.asBool('symbolic_link') ? 'symbolic' : fl.asBool('link') ? 'hard' : null,
    removeDestination: fl.asBool('remove_destination'),
    attributesOnly: fl.asBool('attributes_only'),
    force: fl.asBool('force'),
    sparse,
    reflink,
    warnings,
  })
}
