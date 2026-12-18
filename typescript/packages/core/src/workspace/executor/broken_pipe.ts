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

import { parseShellOptions, SHELL_SPECS } from '../../commands/spec/shell.ts'
import { encodeText } from '../../shell/bytes.ts'
import { PROGRAM_WRAPPERS, readWrapper } from '../lookup/constants.ts'
import type { SessionState } from '../session/session.ts'
import { envChild } from './builtins/env/env.ts'
import { ignoredSignals } from './traps.ts'
import { SIGPIPE } from '../../shell/constants.ts'
import { builtinError } from './builtins/shared.ts'

const WRITE_ERROR = '{name}: write error: Broken pipe\n'
const BARE_WRITE_ERROR = '{name}: write error\n'
const WRITING_OUTPUT = "{name}: error writing 'standard output': Broken pipe\n"
const GZIP = '\ngzip: stdout: Broken pipe\n'
const BZIP2 =
  '\n{name}: I/O or other error, bailing out.  Possible reason follows.\n' +
  '{name}: Broken pipe\n' +
  '\tInput file = {input}, output file = (stdout)\n'
const TAR_ARCHIVE =
  'tar: -: Cannot write: Broken pipe\ntar: Error is not recoverable: exiting now\n'
const TAR_LISTING = 'tar: stdout: write error\n'
const GREP = 'grep: write error: Broken pipe\n'
// The old-style letters of GNU tar that each take the next word as their
// value, in the order the letters stand.
const TAR_VALUED: ReadonlySet<string> = new Set('bfgCFHKLNTVX')

/**
 * What a program says, and the status it ends with, when a write meets a
 * pipe its reader has left while SIGPIPE is ignored (`trap '' PIPE`, which
 * every program the shell runs inherits): the answers of the programs on
 * debian:stable-slim. GNU sed counts the items of the stdio write that
 * failed, which its buffer decides; the table holds the count a line printed
 * once fails with. A program the table does not hold answers as most of
 * coreutils does. Mirrors Python's BROKEN_PIPE.
 */
export const BROKEN_PIPE: Readonly<Record<string, [string, number]>> = {
  ...Object.fromEntries(
    [
      'b2sum',
      'colrm',
      'column',
      'du',
      'hexdump',
      'md5sum',
      'rev',
      'sha1sum',
      'sha224sum',
      'sha256sum',
      'sha384sum',
      'sha512sum',
    ].map((name): [string, [string, number]] => [name, [BARE_WRITE_ERROR, 1]]),
  ),
  ...Object.fromEntries(
    ['dir', 'ls', 'vdir'].map((name): [string, [string, number]] => [name, [WRITE_ERROR, 2]]),
  ),
  ...Object.fromEntries(
    ['egrep', 'fgrep', 'grep', 'rgrep', 'zegrep', 'zfgrep', 'zgrep'].map(
      (name): [string, [string, number]] => [name, [GREP, 2]],
    ),
  ),
  ...Object.fromEntries(
    ['gunzip', 'gzip', 'uncompress', 'zcat'].map((name): [string, [string, number]] => [
      name,
      [GZIP, 2],
    ]),
  ),
  ...Object.fromEntries(
    ['bunzip2', 'bzip2'].map((name): [string, [string, number]] => [name, [BZIP2, 1]]),
  ),
  ...Object.fromEntries(
    ['envsubst', 'strings', 'tee', 'tree', 'unxz', 'unzip', 'xz'].map(
      (name): [string, [string, number]] => [name, ['', 0]],
    ),
  ),
  rg: ['', 1],
  awk: [
    'awk: write failure (Broken pipe)\nawk: close failed on file "/dev/stdout" (Broken pipe)\n',
    2,
  ],
  bc: ['dc: could not write output file: Broken pipe\n', 1],
  cmp: ['cmp: write failed\n', 2],
  diff: ['diff: standard output: Broken pipe\n', 2],
  find: ["find: 'standard output': Broken pipe\nfind: write error\n", 1],
  head: [WRITING_OUTPUT, 1],
  iconv: ['iconv: conversion stopped due to problem in writing the output: Broken pipe\n', 1],
  jq: ['jq: error: writing output failed: Broken pipe\n', 2],
  look: ['look: stdout: Broken pipe\nlook: write error\n', 1],
  sed: ["sed: couldn't write 1 item to stdout: Broken pipe\n", 4],
  sort: ["sort: write failed: 'standard output': Broken pipe\nsort: write error\n", 2],
  tail: [WRITING_OUTPUT, 1],
  tar: [TAR_LISTING, 2],
  xxd: ['xxd: Broken pipe\n', 3],
  yes: ['yes: standard output: Broken pipe\n', 1],
  zip: [
    'zip I/O error: Broken pipe\nzip error: Output file write failure (write error on zip file)\n',
    14,
  ],
}

/**
 * The file bzip2 names as its input: its first operand, else stdin; past
 * `--`, a word that starts with a dash too.
 */
function bzip2Input(args: readonly string[]): string {
  let ended = false
  for (const word of args) {
    if (word === '--' && !ended) ended = true
    else if (ended || !word.startsWith('-')) return word
    else if (word === '-') return '(stdin)'
  }
  return '(stdin)'
}

/**
 * Whether tar is creating an archive it writes to stdout, which it reports as
 * a failed archive write rather than a failed listing.
 */
function tarArchiveOut(args: readonly string[]): boolean {
  let create = false
  let archive = '-'
  for (let i = 0; i < args.length; i++) {
    const word = args[i] ?? ''
    if (word === '--') break
    if (word === '--create' || word === '-c') {
      create = true
    } else if (word.startsWith('--file=')) {
      archive = word.slice('--file='.length)
    } else if (word === '--file' && i + 1 < args.length) {
      archive = args[i + 1] ?? ''
      i += 1
    } else if (i === 0 && !word.startsWith('-')) {
      create = word.includes('c')
      const valued: string[] = []
      for (const letter of word) if (TAR_VALUED.has(letter)) valued.push(letter)
      const at = valued.indexOf('f')
      if (at >= 0 && i + 1 + at < args.length) archive = args[i + 1 + at] ?? ''
      i += valued.length
    } else if (word.startsWith('-') && !word.startsWith('--')) {
      const letters = word.slice(1)
      create = create || letters.includes('c')
      const at = letters.indexOf('f')
      if (at >= 0) {
        const rest = letters.slice(at + 1)
        if (rest !== '') {
          archive = rest
        } else if (i + 1 < args.length) {
          archive = args[i + 1] ?? ''
          i += 1
        }
      }
    }
  }
  return create && archive === '-'
}

/**
 * The words of the program that writes: the one `env`, `exec`, `command`,
 * `timeout` or a wrapper that execs its program runs, as each reads its words;
 * `words` as they are for any other program. Mirrors Python's _writer_words.
 */
function writerWords(given: readonly string[], session: SessionState): readonly string[] {
  let words = given
  while (words.length > 0) {
    const head = words[0] ?? ''
    const name = head.slice(head.lastIndexOf('/') + 1)
    const args = words.slice(1)
    if (name === 'env') {
      const child = envChild([...args], session)
      if (typeof child === 'string' || child[0].length === 0) return words
      words = child[0]
    } else if (name === 'exec' || name === 'command') {
      let i = 0
      while (i < args.length && (args[i] ?? '').startsWith('-') && args[i] !== '-') {
        const option = args[i] ?? ''
        if (option === '--') {
          i += 1
          break
        }
        if (name === 'command' && (option.includes('v') || option.includes('V'))) return words
        i += option === '-a' ? 2 : 1
      }
      if (i >= args.length) return words
      words = args.slice(i)
    } else if (PROGRAM_WRAPPERS.has(name)) {
      const [at] = readWrapper(name, args)
      if (at === null || at >= args.length) return words
      words = args.slice(at)
    } else if (name === 'timeout') {
      const { operands } = parseShellOptions(SHELL_SPECS.timeout, args)
      if (operands.length < 2) return words
      words = operands.slice(1)
    } else {
      return words
    }
  }
  return words
}

/**
 * What a command a closed pipe refused a write says on its stderr, and the
 * status it ends with, where its shell ignores SIGPIPE: a program in its own
 * words (behind `env`, `timeout` and the other wrappers, the program they
 * run), and a builtin or a function (`program` false), whose write is the
 * shell's, as the shell, with 1. Null where the shell does not ignore it, as
 * the signal ends the command first. Mirrors Python's broken_pipe.
 */
export function brokenPipe(
  given: readonly string[],
  session: SessionState,
  program = true,
): [Uint8Array, number] | null {
  if (!ignoredSignals(session).has(SIGPIPE)) return null
  const words = writerWords(given, session)
  const head = words[0] ?? ''
  if (!program) return [builtinError(head, 'write error: Broken pipe'), 1]
  const name = head.slice(head.lastIndexOf('/') + 1)
  const args = words.slice(1)
  const [found, status] = Object.hasOwn(BROKEN_PIPE, name)
    ? (BROKEN_PIPE[name] ?? [WRITE_ERROR, 1])
    : [WRITE_ERROR, 1]
  const message = name === 'tar' && tarArchiveOut(args) ? TAR_ARCHIVE : found
  const input = bzip2Input(args)
  const fill = (_: string, key: string): string => (key === 'name' ? name : input)
  return [encodeText(message.replace(/\{(name|input)\}/g, fill)), status]
}
