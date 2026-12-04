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

import type { CompiledSpec } from './compile.ts'

export interface OldStyleArgv {
  // The rewritten words.
  argv: string[]
  // Original argv positions; synthesized flags use the cluster's position.
  origins: number[]
  // The cluster letter whose argument ran off the end of the line.
  needsValue: string | null
  // What the program says of a first word it reads as an obsolete count
  // and cannot take, exit 1.
  refusal: string | null
}

/**
 * Rewrite GNU tar's old option style into ordinary dashed flags.
 *
 * tar's first word, when it carries no leading dash, is a cluster of
 * option letters whose arguments follow it as separate words in letter
 * order: `tar xzCf dir a.tgz` is `-x -z -C dir -f a.tgz`. Only the first
 * word reads this way, which is GNU's own rule (`tar -v czf a.tgz f` is
 * a usage error), so a line that already starts with a dash is returned
 * untouched.
 *
 * Per letter, not one `-xzCf` token, because the getopt cluster rules
 * cannot express what a tar cluster can: it may hold several
 * argument-taking letters (`tar cvfb a.tar 20 f`) and it may continue
 * past one (`tar cfz a.tgz f` gzips, where getopt would read `z` as f's
 * value). An argument is taken verbatim, dash or not, the way GNU does:
 * `tar xzf -C ex` looks for an archive literally named `-C`.
 *
 * An undeclared letter becomes an undeclared flag token and is refused
 * by the parser's own scan, so this only reports the one error getopt
 * cannot see: a value letter with nothing left to consume. Pair options
 * are not expanded here; no tool spells old style and a two-token option
 * at once. Mirrors Python's `expand_old_style`.
 */
export function expandOldStyle(cs: CompiledSpec, argv: string[]): OldStyleArgv {
  const first = argv[0]
  if (first === undefined || first.startsWith('-')) {
    return {
      argv: [...argv],
      origins: argv.map((_, idx) => idx),
      needsValue: null,
      refusal: null,
    }
  }
  const out: string[] = []
  const origins: number[] = []
  let nxt = 1
  for (const ch of first) {
    out.push(`-${ch}`)
    origins.push(0)
    if (!cs.valueSpellings.includes(`-${ch}`)) continue
    const value = argv[nxt]
    if (value === undefined) {
      return { argv: out, origins, needsValue: ch, refusal: null }
    }
    out.push(value)
    origins.push(nxt)
    nxt += 1
  }
  for (let idx = nxt; idx < argv.length; idx++) {
    const word = argv[idx]
    if (word === undefined) continue
    out.push(word)
    origins.push(idx)
  }
  return { argv: out, origins, needsValue: null, refusal: null }
}

const COUNT_MAX = (1n << 64n) - 1n
const DEFAULT_COUNT = 10n
// What tail counts in after an obsolete count, and how many of it.
const TAIL_UNITS: Readonly<Record<string, bigint>> = { b: 512n, c: 1n, l: 1n }
// The letters after head's obsolete count: bytes and how many each stands
// for, lines, and the options a letter turns on.
const HEAD_BYTES: Readonly<Record<string, bigint>> = { b: 512n, k: 1024n, m: 1048576n, c: 1n }
const HEAD_OPTIONS: Readonly<Record<string, string>> = { q: '-q', v: '-v', z: '-z' }

// The ASCII digits a word opens with.
function leadingDigits(word: string): string {
  return /^[0-9]*/.exec(word)?.[0] ?? ''
}

// The number a run of digits spells, leading zeros and all; a BigInt reads
// a run of any length. Mirrors Python's _count_of.
function countOf(digits: string): bigint {
  return BigInt(digits)
}

/**
 * The options tail's obsolete first word stands for, its refusal of one, or
 * null for a line that is not in the obsolete form.
 *
 * The form is one option and at most one file, `[+-][NUM][bcl][f]`: a count
 * from the end, or from the start under `+`, in 512-byte blocks, bytes or
 * lines, then `f` to follow. `--` may stand before the file. Measured on
 * coreutils 9.7: `tail +2 f` and `tail -2 -- f` read it, `tail +2 f g` and
 * `tail +2 -q f` name a file `+2`. Mirrors Python's `_tail_count`.
 */
function tailCount(argv: readonly string[]): string[] | string | null {
  const word = argv[0] ?? ''
  const rest = argv.slice(1)
  const only = rest[0]
  const alone =
    only === undefined || (rest.length === 1 && !(only.startsWith('-') && only.length > 1))
  if (!alone && !(rest.length <= 2 && only === '--')) return null
  const sign = word.slice(0, 1)
  if ((sign !== '+' && sign !== '-') || word === '-' || word === '-c') return null
  const body = word.slice(1)
  const digits = leadingDigits(body)
  const letter = body.slice(digits.length, digits.length + 1)
  const unit = letter in TAIL_UNITS ? letter : ''
  const follow = body.slice(digits.length + unit.length)
  if (follow !== '' && follow !== 'f') return null
  let count = digits === '' ? DEFAULT_COUNT : countOf(digits)
  if (count > COUNT_MAX) {
    return `tail: invalid number: '${word}': Numerical result out of range`
  }
  count *= TAIL_UNITS[unit] ?? 1n
  if (count > COUNT_MAX) return `tail: invalid number: '${word}'`
  const option = unit === 'b' || unit === 'c' ? '-c' : '-n'
  const value = `${sign === '+' ? '+' : ''}${count.toString()}`
  return follow === '' ? [option, value] : [option, value, '-f']
}

/**
 * The options head's obsolete first word stands for, its refusal of one, or
 * null for a word that is not a dash and a digit.
 *
 * `-NUM` and then letters, each read in turn: `b`, `k` and `m` count bytes
 * in blocks of 512, 1024 and 1048576, `c` single bytes, `l` lines, and `q`,
 * `v` and `z` are the options. A count too large to hold is every line or
 * byte there is. Mirrors Python's `_head_count`.
 */
function headCount(word: string): string[] | string | null {
  if (!/^-[0-9]/.test(word)) return null
  const body = word.slice(1)
  const digits = leadingDigits(body)
  let option = '-n'
  let scale = 1n
  const options: string[] = []
  for (const letter of body.slice(digits.length)) {
    const bytes = HEAD_BYTES[letter]
    const named = HEAD_OPTIONS[letter]
    if (bytes !== undefined) {
      option = '-c'
      scale = bytes
    } else if (letter === 'l') {
      option = '-n'
      scale = 1n
    } else if (named !== undefined) {
      options.push(named)
    } else {
      return `head: invalid trailing option -- ${letter}\nTry 'head --help' for more information.`
    }
  }
  const count = countOf(digits) * scale
  return [option, (count > COUNT_MAX ? COUNT_MAX : count).toString(), ...options]
}

/**
 * Rewrite the obsolete count head and tail take as their first word into
 * the options it stands for: `head -2` is `-n 2`, `tail +2` is `-n +2` and
 * `tail -3c` is `-c 3`.
 *
 * Only the first word reads this way. A digit option anywhere else is left
 * for the scan, which refuses it in the program's own words. A first word
 * the program refuses is left out of the scan, so it is never read as a
 * file to open. Mirrors Python's `expand_obsolete_count`.
 */
export function expandObsoleteCount(cmdName: string, argv: string[]): OldStyleArgv {
  const first = argv[0]
  const origins = argv.map((_, idx) => idx)
  const same = { argv: [...argv], origins, needsValue: null, refusal: null }
  if (first === undefined) return same
  const words = cmdName === 'tail' ? tailCount(argv) : headCount(first)
  if (words === null) return same
  if (typeof words === 'string') {
    return { argv: argv.slice(1), origins: origins.slice(1), needsValue: null, refusal: words }
  }
  return {
    argv: [...words, ...argv.slice(1)],
    origins: [...words.map(() => 0), ...origins.slice(1)],
    needsValue: null,
    refusal: null,
  }
}
