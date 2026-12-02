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

import { encodeText } from '../../shell/bytes.ts'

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
const ENV_OPTIONS_WITH_VALUES: ReadonlySet<string> = new Set([
  '-u',
  '-C',
  '-S',
  '--unset',
  '--chdir',
  '--split-string',
])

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
  ...Object.fromEntries(['fd', 'rg'].map((name): [string, [string, number]] => [name, ['', 1]])),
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

/** The file bzip2 names as its input: its first operand, else stdin. */
function bzip2Input(args: readonly string[]): string {
  for (const word of args) {
    if (word === '-' || !word.startsWith('-')) return word === '-' ? '(stdin)' : word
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
    if (word === '--create' || word === '-c') {
      create = true
    } else if (word.startsWith('--file=')) {
      archive = word.slice('--file='.length)
    } else if (word === '--file' && i + 1 < args.length) {
      archive = args[i + 1] ?? ''
      i += 1
    } else if (
      (i === 0 && !word.startsWith('-')) ||
      (word.startsWith('-') && !word.startsWith('--'))
    ) {
      const letters = word.replace(/^-+/, '')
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
 * The words of the program `env` execs, which is the one that writes; `words`
 * as they are for any other program.
 */
function runByEnv(words: readonly string[]): readonly string[] {
  const head = words[0] ?? ''
  if (head.slice(head.lastIndexOf('/') + 1) !== 'env') return words
  let i = 1
  while (i < words.length && (words[i] ?? '').startsWith('-')) {
    if (words[i] === '--') {
      i += 1
      break
    }
    i += ENV_OPTIONS_WITH_VALUES.has(words[i] ?? '') ? 2 : 1
  }
  while (i < words.length && (words[i] ?? '').includes('=')) i += 1
  return i < words.length ? runByEnv(words.slice(i)) : words
}

/**
 * What a program a closed pipe refused a write says on its stderr, and the
 * status it ends with, when its shell ignores SIGPIPE; behind `env`, the
 * program it runs. Mirrors Python's broken_pipe.
 */
export function brokenPipe(given: readonly string[]): [Uint8Array, number] {
  const words = runByEnv(given)
  const head = words[0] ?? ''
  const name = head.slice(head.lastIndexOf('/') + 1)
  const args = words.slice(1)
  const [found, status] = BROKEN_PIPE[name] ?? [WRITE_ERROR, 1]
  const message = name === 'tar' && tarArchiveOut(args) ? TAR_ARCHIVE : found
  return [
    encodeText(message.replaceAll('{name}', name).replaceAll('{input}', bzip2Input(args))),
    status,
  ]
}
