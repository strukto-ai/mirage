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
import { CommandSpec, Argument } from '../types.ts'
import { PATHS_OPERAND, PATH_OPERAND, TEXTS_OPERAND } from '../constants.ts'

// gunzip is `gzip -d` and zcat `gzip -cd`, and each takes all of gzip's
// options: -l lists, -t tests, -N restores and -n drops the stored name and
// time, -r walks directories, and the digits are no-ops past gzip.
const GZIP_ARGUMENTS = [
  new Argument(['-c', '--stdout', '--to-stdout'], { action: 'store_true' }),
  new Argument(['-d', '--decompress', '--uncompress'], { action: 'store_true' }),
  new Argument(['-f', '--force'], { action: 'store_true' }),
  new Argument(['-k', '--keep'], { action: 'store_true' }),
  new Argument(['-l', '--list'], { action: 'store_true' }),
  new Argument(['-n', '--no-name'], { action: 'store_true' }),
  new Argument(['-N', '--name'], { action: 'store_true' }),
  new Argument(['-q', '--quiet'], { action: 'store_true' }),
  new Argument(['-r', '--recursive'], { action: 'store_true' }),
  new Argument(['-S', '--suffix']),
  new Argument(['-t', '--test'], { action: 'store_true' }),
  new Argument(['-v', '--verbose'], { action: 'store_true' }),
  new Argument('-h', { action: 'store_true' }),
  new Argument(['-L', '--license'], { action: 'store_true' }),
  new Argument('-V', { action: 'store_true' }),
  new Argument('--rsyncable', { action: 'store_true' }),
  new Argument('--synchronous', { action: 'store_true' }),
  new Argument(['-1', '--fast'], { action: 'store_true' }),
  ...Array.from(
    { length: 7 },
    (_, i) => new Argument(`-${String(i + 2)}`, { action: 'store_true' }),
  ),
  new Argument(['-9', '--best'], { action: 'store_true' }),
  PATHS_OPERAND,
]

const XZ_FILTERS = [
  'lzma1',
  'lzma2',
  'x86',
  'powerpc',
  'ia64',
  'arm',
  'armthumb',
  'arm64',
  'sparc',
  'riscv',
  'delta',
] as const

const XZ_ARGUMENTS = [
  new Argument(['-z', '--compress'], { action: 'store_true' }),
  new Argument(['-d', '--decompress', '--uncompress'], { action: 'store_true' }),
  new Argument(['-t', '--test'], { action: 'store_true' }),
  new Argument(['-l', '--list'], { action: 'store_true' }),
  new Argument(['-k', '--keep'], { action: 'store_true' }),
  new Argument(['-f', '--force'], { action: 'store_true' }),
  new Argument(['-c', '--stdout', '--to-stdout'], { action: 'store_true' }),
  new Argument(['-q', '--quiet'], { action: 'count' }),
  new Argument(['-v', '--verbose'], { action: 'count' }),
  new Argument(['-e', '--extreme'], { action: 'store_true' }),
  new Argument(['-0', '--fast'], { action: 'store_true' }),
  new Argument('-1', { action: 'store_true' }),
  new Argument('-2', { action: 'store_true' }),
  new Argument('-3', { action: 'store_true' }),
  new Argument('-4', { action: 'store_true' }),
  new Argument('-5', { action: 'store_true' }),
  new Argument('-6', { action: 'store_true' }),
  new Argument('-7', { action: 'store_true' }),
  new Argument('-8', { action: 'store_true' }),
  new Argument(['-9', '--best'], { action: 'store_true' }),
  new Argument(['-T', '--threads']),
  new Argument(['-C', '--check']),
  new Argument(['-F', '--format']),
  new Argument(['-S', '--suffix']),
  new Argument(['-Q', '--no-warn'], { action: 'store_true' }),
  new Argument('--single-stream', { action: 'store_true' }),
  new Argument('--ignore-check', { action: 'store_true' }),
  new Argument('--robot', { action: 'store_true' }),
  new Argument('--block-size'),
  new Argument('--block-list'),
  new Argument('--filters'),
  ...Array.from({ length: 9 }, (_, i) => new Argument(`--filters${String(i + 1)}`)),
  new Argument('--filters-help', { action: 'store_true' }),
  ...XZ_FILTERS.map((name) => new Argument(`--${name}`, { nargs: '?', attachedOnly: true })),
  new Argument('-h', { action: 'store_true' }),
  new Argument(['-H', '--long-help'], { action: 'store_true' }),
  new Argument('-V', { action: 'store_true' }),
  PATHS_OPERAND,
]

const BZIP2_ARGUMENTS = [
  new Argument(['-z', '--compress'], { action: 'store_true' }),
  new Argument(['-d', '--decompress'], { action: 'store_true' }),
  new Argument(['-t', '--test'], { action: 'store_true' }),
  new Argument(['-k', '--keep'], { action: 'store_true' }),
  new Argument(['-f', '--force'], { action: 'store_true' }),
  new Argument(['-c', '--stdout'], { action: 'store_true' }),
  new Argument(['-q', '--quiet'], { action: 'store_true' }),
  new Argument(['-v', '--verbose'], { action: 'count' }),
  new Argument(['-s', '--small'], { action: 'store_true' }),
  new Argument(['-1', '--fast'], { action: 'store_true' }),
  new Argument('-2', { action: 'store_true' }),
  new Argument('-3', { action: 'store_true' }),
  new Argument('-4', { action: 'store_true' }),
  new Argument('-5', { action: 'store_true' }),
  new Argument('-6', { action: 'store_true' }),
  new Argument('-7', { action: 'store_true' }),
  new Argument('-8', { action: 'store_true' }),
  new Argument(['-9', '--best'], { action: 'store_true' }),
  new Argument('--repetitive-fast', { action: 'store_true' }),
  new Argument('--repetitive-best', { action: 'store_true' }),
  new Argument('--exponential', { action: 'store_true' }),
  new Argument('-h', { action: 'store_true' }),
  new Argument(['-L', '--license'], { action: 'store_true' }),
  new Argument('-V', { action: 'store_true' }),
  PATHS_OPERAND,
]

const ZIP_LEVELS: Argument[] = []
for (let n = 1; n <= 9; n++) {
  ZIP_LEVELS.push(
    new Argument([`-${String(n)}`, `--compress-${String(n)}`], { action: 'store_true' }),
  )
}

export const SPECS: Record<string, CommandSpec> = {
  gunzip: new CommandSpec({ arguments: GZIP_ARGUMENTS }),
  gzip: new CommandSpec({ arguments: GZIP_ARGUMENTS }),
  tar: new CommandSpec({
    arguments: [
      new Argument(['-c', '--create'], { action: 'store_true' }),
      new Argument(['-x', '--extract'], { action: 'store_true' }),
      new Argument(['-t', '--list'], { action: 'store_true' }),
      new Argument(['-r', '--append'], { action: 'store_true' }),
      new Argument(['-u', '--update'], { action: 'store_true' }),
      new Argument('--delete', { action: 'store_true' }),
      new Argument(['-d', '--diff'], { action: 'store_true' }),
      new Argument(['-A', '--catenate'], { action: 'store_true' }),
      new Argument(['-z', '--gzip'], { action: 'store_true' }),
      new Argument(['-j', '--bzip2'], { action: 'store_true' }),
      new Argument(['-J', '--xz'], { action: 'store_true' }),
      new Argument(['-v', '--verbose'], { action: 'count' }),
      new Argument(['-h', '--dereference'], { action: 'store_true' }),
      new Argument(['-O', '--to-stdout'], { action: 'store_true' }),
      new Argument(['-a', '--auto-compress'], { action: 'store_true' }),
      new Argument(['-k', '--keep-old-files'], { action: 'store_true' }),
      new Argument('--overwrite', { action: 'store_true' }),
      new Argument('--skip-old-files', { action: 'store_true' }),
      new Argument(['-p', '--preserve-permissions'], { action: 'store_true' }),
      new Argument(['-P', '--absolute-names'], { action: 'store_true' }),
      new Argument(['-m', '--touch'], { action: 'store_true' }),
      new Argument('--numeric-owner', { action: 'store_true' }),
      new Argument('--owner'),
      new Argument('--group'),
      new Argument('--mtime'),
      new Argument('--sort'),
      new Argument('--transform', { action: 'append' }),
      new Argument(['-T', '--files-from'], { action: 'append', type: 'path' }),
      new Argument('--null', { action: 'store_true' }),
      new Argument(['-X', '--exclude-from'], { action: 'append', type: 'path' }),
      new Argument('--exclude-vcs', { action: 'store_true' }),
      new Argument('--wildcards', { action: 'store_true' }),
      new Argument('--no-wildcards', { action: 'store_true' }),
      new Argument('--anchored', { action: 'store_true' }),
      new Argument('--no-anchored', { action: 'store_true' }),
      new Argument(['-f', '--file'], { type: 'path' }),
      new Argument(['-C', '--directory'], { action: 'append', type: 'path' }),
      new Argument('--strip-components'),
      // Bare, the folder is the archive's name; `=` alone is none.
      new Argument('--one-top-level', { nargs: '?', attachedOnly: true }),
      new Argument('--exclude', { action: 'append' }),
      new Argument('--one-file-system', { action: 'store_true' }),
      // Each holds for the operands typed after it: one that follows
      // --no-recursion names itself and nothing under it.
      new Argument('--recursion', { action: 'store_true' }),
      new Argument('--no-recursion', { action: 'store_true' }),
      new Argument('paths', {
        metavar: '',
        type: 'path',
        nargs: '*',
        textWhen: ['-x', '-t', '--delete', '-d'],
      }),
    ],
    oldOptionStyle: true,
    operandBase: '-C',
  }),
  unzip: new CommandSpec({
    arguments: [
      new Argument('-o', { action: 'store_true' }),
      new Argument('-n', { action: 'store_true' }),
      new Argument('-l', { action: 'store_true' }),
      new Argument('-d', { type: 'path' }),
      new Argument('-q', { action: 'count' }),
      new Argument('-p', { action: 'store_true' }),
      new Argument('-c', { action: 'store_true' }),
      new Argument('-t', { action: 'store_true' }),
      new Argument('-v', { action: 'store_true' }),
      new Argument('-x', {
        action: 'store_true',
        help: 'Exclude the following member patterns up to -d.',
      }),
      new Argument('-Z', { action: 'store_true' }),
      new Argument('-1', { action: 'store_true' }),
      new Argument('-2', { action: 'store_true' }),
      new Argument('-s', { action: 'store_true' }),
      new Argument('-m', { action: 'store_true' }),
      new Argument('-h', { action: 'store_true' }),
      new Argument('-j', { action: 'store_true' }),
      new Argument('-u', { action: 'store_true' }),
      new Argument('-f', { action: 'store_true' }),
      new Argument('-z', { action: 'store_true' }),
      new Argument('-C', { action: 'store_true' }),
      new Argument('-a', { action: 'count' }),
      new Argument('-L', { action: 'count' }),
      new Argument('-X', { action: 'store_true' }),
      new Argument('-U', { action: 'count' }),
      PATH_OPERAND,
      TEXTS_OPERAND,
    ],
  }),
  zcat: new CommandSpec({ arguments: GZIP_ARGUMENTS }),
  zip: new CommandSpec({
    arguments: [
      new Argument(['-r', '--recurse-paths'], { action: 'store_true' }),
      new Argument(['-j', '--junk-paths'], { action: 'store_true' }),
      new Argument(['-q', '--quiet'], { action: 'store_true' }),
      new Argument(['-X', '--no-extra', '--strip-extra'], { action: 'store_true' }),
      new Argument(['-y', '--symlinks'], { action: 'store_true' }),
      new Argument(['-x', '--exclude'], { action: 'append' }),
      new Argument(['-i', '--include'], { action: 'append' }),
      new Argument(['-u', '--update'], { action: 'store_true' }),
      new Argument(['-f', '--freshen'], { action: 'store_true' }),
      new Argument(['-d', '--delete'], { action: 'store_true' }),
      new Argument(['-m', '--move'], { action: 'store_true' }),
      new Argument(['-T', '--test'], { action: 'store_true' }),
      new Argument(['-v', '--verbose'], { action: 'store_true' }),
      new Argument(['-l', '--to-crlf'], { action: 'count' }),
      new Argument('--from-crlf', { action: 'store_true' }),
      new Argument(['-D', '--no-dir-entries'], { action: 'store_true' }),
      new Argument(['-b', '--temp-path'], { type: 'path' }),
      new Argument(['-c', '--entry-comments'], { action: 'store_true' }),
      new Argument(['-z', '--archive-comment'], { action: 'store_true' }),
      new Argument(['-@', '--names-stdin'], { action: 'store_true' }),
      new Argument(['-0', '--store'], { action: 'store_true' }),
      ...ZIP_LEVELS,
      PATHS_OPERAND,
    ],
  }),
  xz: new CommandSpec({
    description: 'Compress or decompress .xz files.',
    arguments: XZ_ARGUMENTS,
  }),
  unxz: new CommandSpec({
    description: 'Decompress .xz files.',
    arguments: XZ_ARGUMENTS,
  }),
  xzcat: new CommandSpec({
    description: 'Decompress .xz files to standard output.',
    arguments: XZ_ARGUMENTS,
  }),
  lzma: new CommandSpec({
    description: 'Compress or decompress .lzma files.',
    arguments: XZ_ARGUMENTS,
  }),
  unlzma: new CommandSpec({
    description: 'Decompress .lzma files.',
    arguments: XZ_ARGUMENTS,
  }),
  lzcat: new CommandSpec({
    description: 'Decompress .lzma files to standard output.',
    arguments: XZ_ARGUMENTS,
  }),
  bzip2: new CommandSpec({
    description: 'Compress or decompress .bz2 files.',
    arguments: BZIP2_ARGUMENTS,
    allowAbbrev: false,
  }),
  bunzip2: new CommandSpec({
    description: 'Decompress .bz2 files.',
    arguments: BZIP2_ARGUMENTS,
    allowAbbrev: false,
  }),
  bzcat: new CommandSpec({
    description: 'Decompress .bz2 files to standard output.',
    arguments: BZIP2_ARGUMENTS,
    allowAbbrev: false,
  }),
}
