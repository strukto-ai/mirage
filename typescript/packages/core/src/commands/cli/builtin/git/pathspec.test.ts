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

import { PathSpec } from '../../../../types.ts'
import { expect, it } from 'vitest'
import {
  EmptyPathspecError,
  GitError,
  OutsideRepositoryError,
  UnsupportedPathspecError,
} from './errors.ts'
import {
  covers,
  folderPattern,
  leftWhole,
  matched,
  mayHold,
  pathspecPatterns,
  pathspecSelects,
  patternRoots,
  repoRelative,
  wildcard,
} from './pathspec.ts'
import type { PathPattern, RepoLocation } from './types.ts'
import {
  ambiguous,
  FOLDERS,
  tells,
  written,
  type Answer,
} from '../../../../../tests/fixtures/git_lines.ts'

const LOCATION: RepoLocation = {
  gitdir: PathSpec.fromStrPath('/repo/.git'),
  commondir: PathSpec.fromStrPath('/repo/.git'),
  worktree: PathSpec.fromStrPath('/repo'),
  mountRoot: PathSpec.fromStrPath('/repo/'),
}

const INSIDE = ['lib', 'src', 'src/i', 'src/gen', 'src/[id]']

/** Pathspecs typed at the top of a repository. */
const patternsOf = (...operands: string[]): PathPattern[] =>
  pathspecPatterns(LOCATION, '/repo', operands)

it('takes a doubled leading slash for one', () => {
  expect(repoRelative(LOCATION, '/repo', '//repo//a.txt')).toBe('a.txt')
})

it.each<[string, string, string[]]>([
  [':/', '', []],
  [':/a.txt', 'a.txt', []],
  [':///a.txt', 'a.txt', []],
  [':/:a.txt', 'a.txt', []],
  [':/:/a.txt', '/a.txt', []],
  [':(top)d//../a.txt', 'd//../a.txt', []],
  [':', 'docs', []],
  ['::a.txt', 'docs/a.txt', []],
  [':a.txt', 'docs/a.txt', []],
  ['sub/', 'docs/sub/', []],
  ['../a.txt', 'a.txt', []],
  [':!a.txt', 'docs/a.txt', ['exclude']],
  [':^../a.txt', 'a.txt', ['exclude']],
  [':!/a.txt', 'a.txt', ['exclude']],
  [':/!a.txt', 'a.txt', ['exclude']],
  [':!:!a.txt', 'docs/!a.txt', ['exclude']],
  [':(exclude)*.md', 'docs/*.md', ['exclude']],
  [':(,literal,)*.md', 'docs/*.md', ['literal']],
  [':(exclude,glob)**/a', 'docs/**/a', ['exclude', 'glob']],
  [':(top,icase)A.txt', 'A.txt', ['icase']],
])('reads %j off the line as %j with %j', (operand, path, magic) => {
  const read = pathspecPatterns(LOCATION, '/repo/docs', ['x', operand])[1]
  const named = ['exclude', 'literal', 'glob', 'icase'] as const
  expect([read?.typed, read?.path]).toEqual([operand, path])
  expect(named.filter((name) => read?.[name])).toEqual(magic)
})

it('leaves exclusions alone out of a folder', () => {
  const paths = (operands: string[], alone?: string): string[] =>
    pathspecPatterns(LOCATION, '/repo/docs', operands, alone).map(({ path }) => path)
  expect(paths([':!a.txt'])).toEqual(['docs/a.txt', ''])
  expect(paths([':!a.txt'], 'docs')).toEqual(['docs/a.txt', 'docs'])
  expect(paths([':!a.txt', '.'], 'x')).toEqual(['docs/a.txt', 'docs'])
})

it('takes a folder named like a pattern for only itself', () => {
  expect(matched(['[id]/a', 'i/a', 'd'], folderPattern('[id]'))).toEqual(new Set(['[id]/a']))
})

it('selects both a file and the directory of its name', () => {
  const [pattern] = patternsOf('slot')
  if (pattern === undefined) throw new Error('no pathspec')
  expect(matched(['slot', 'slot/child', 'other'], pattern)).toEqual(new Set(['slot', 'slot/child']))
})

// Twin of test_a_pathspec_names_a_path_a_directory_or_a_glob.
it.each<[string, string[], boolean]>([
  ['docs/a.md', ['.'], true],
  ['docs/a.md', ['docs'], true],
  ['docs/a.md', ['doc'], false],
  ['docs/a.md', ['docs/a.md'], true],
  ['docs/sub/a.md', ['*.md'], true],
  ['docs/a.md', ['docs/*.txt', '*.md'], true],
  ['a.txt', ['docs'], false],
  ['a.txt', ['a.txt/'], false],
  ['docs/a.md', [':/:/'], false],
  ['docs/a.md', [':!docs'], false],
  ['docs/a.md', [':!docs/'], false],
  ['docs/a.md', [':!docs/*.md'], false],
  ['docs/a.md', [':!sub'], true],
  ['docs/a.md', ['docs', ':!*.txt'], true],
  ['docs/a.md', ['docs/a.md', ':!docs'], false],
  ['docs/a.md', [':(glob)*.md'], false],
  ['docs/a.md', [':(glob)docs/*.md'], true],
  ['docs/sub/a.md', [':(glob)docs/*.md'], false],
  ['docs/sub/a.md', [':(glob)docs/**/*.md'], true],
  ['docs/a.md', [':(glob)docs/**/a.md'], true],
  ['docs/sub/a.md', [':(glob)docs/**'], true],
  ['docs/sub/a.md', [':(glob)docs/***/a.md'], true],
  ['docs/a.md', [':(glob)docs'], true],
  ['docs/sub/a.md', [':(glob)docs/s**.md'], false],
  ['docs/*.md', [':(literal)docs/*.md'], true],
  ['docs/a.md', [':(literal)docs/*.md'], false],
  ['docs/*.md', ['docs/\\*.md'], true],
  ['docs/a.md', ['docs/\\*.md'], false],
  ['docs/a.md', [':(icase)DOCS/A.MD'], true],
  ['docs/a.md', [':(icase,glob)D?CS/*.Md'], true],
])('names %s by %j: %s', (path, operands, expected) => {
  expect(pathspecSelects(path, patternsOf(...operands))).toBe(expected)
})

it('leaves the folder of the line as it is spelled under icase', () => {
  const location = { ...LOCATION, prefix: 'docs/' }
  const specs = pathspecPatterns(location, '/repo/docs', [':(icase)A.md'])
  expect(pathspecSelects('docs/a.md', specs)).toBe(true)
  expect(pathspecSelects('DOCS/a.md', specs)).toBe(false)
})

it.each([
  ['', EmptyPathspecError, 'empty string is not a valid pathspec'],
  ['/elsewhere/a', OutsideRepositoryError, "/elsewhere/a: '/elsewhere"],
  [':!../x', OutsideRepositoryError, ":!../x: '../x' is outside"],
  [':(attr:x)a', UnsupportedPathspecError, 'unsupported pathspec magic'],
  [':(no{})a', GitError, "Invalid pathspec magic 'no{}' in ':(no{})a'"],
  [':!@a', GitError, "Unimplemented pathspec magic '@' in ':!@a'"],
])('refuses %j', (operand, error, words) => {
  expect(() => patternsOf(operand)).toThrow(error)
  expect(() => patternsOf(operand)).toThrow(words)
})

// Twin of test_pattern_roots_are_where_every_named_path_lies.
it.each<[string[], string[] | null]>([
  [
    ['a.txt', 'docs/'],
    ['a.txt', 'docs'],
  ],
  [
    ['src/*.py', 'lib/x?/y'],
    ['src', 'lib'],
  ],
  [['src/[ab].c'], ['src']],
  [[':(literal)src/[ab].c'], ['src/[ab].c']],
  [['src', ':!src/gen'], ['src']],
  [['*.c'], null],
  [['a.txt', '.'], null],
  [[':(icase)src'], null],
  [[':!src'], null],
  [[], null],
])('%j lies in %j', (operands, roots) => {
  expect(patternRoots(patternsOf(...operands))).toEqual(roots)
})

// Twin of test_a_walk_goes_only_where_a_pathspec_may_name_something.
it.each<[string[], string[], string[], string[]]>([
  [['src/a.c'], ['src'], [], []],
  [['src/'], INSIDE.slice(1), INSIDE.slice(1), []],
  [['src/*.c'], INSIDE.slice(1), [], []],
  [['src/[id]/a.c'], ['src', 'src/i', 'src/[id]'], [], []],
  [[':(glob)src/*.c'], ['src'], [], []],
  [[':(glob)src/*/a.c'], INSIDE.slice(1), [], []],
  [[':(icase)SRC/GEN'], ['src', 'src/gen'], ['src/gen'], []],
  [[':!src/gen'], INSIDE, INSIDE, ['src/gen']],
  [[':!src/*'], INSIDE, INSIDE, INSIDE.slice(1)],
  [[':!*/gen/*'], INSIDE, INSIDE, ['src/gen']],
  [[':!*.c'], INSIDE, INSIDE, []],
  [[':(exclude,glob)**/gen/**'], INSIDE, INSIDE, ['src/gen']],
  [[':(exclude,glob)src/*'], INSIDE, INSIDE, []],
])('%j enters %j, takes %j whole and skips %j', (operands, entered, whole, skipped) => {
  const specs = patternsOf(...operands)
  expect(INSIDE.filter((at) => mayHold(at, specs))).toEqual(entered)
  expect(INSIDE.filter((at) => covers(at, specs))).toEqual(whole)
  expect(INSIDE.filter((at) => leftWhole(at, specs))).toEqual(skipped)
})

it.each([
  ['*.md', true],
  ['no?such', true],
  ['no[such', true],
  ['no]such', false],
  // A backslash takes the character after it as it is (git 2.50.1).
  ['no\\such', false],
  ['no\\*such', false],
  ['no\\\\*such', true],
  ['no\\\\\\*such', false],
  ['no\\*such*', true],
  ['nosuch\\', false],
])('takes %s for a pattern by a wildcard it does not escape: %s', (word, pattern) => {
  expect(wildcard(word)).toBe(pattern)
})

// What git 2.50.1 prints for these lines at the top of `FOLDERS`.
const READS: Record<string, string> = {
  "ls-files -- ':!d'": 'K/A.TXT a.txt b.md q*.txt q1.txt',
  "ls-files -- ':^d/e' ':(exclude)*.md'": 'K/A.TXT a.txt d/a.txt q*.txt q1.txt',
  "ls-files -- '*.txt' ':!d/'": 'a.txt q*.txt q1.txt',
  "ls-files -- ':(glob)*.txt'": 'a.txt q*.txt q1.txt',
  "ls-files -- ':(glob)**/a.txt'": 'a.txt d/a.txt d/e/a.txt',
  "ls-files -- ':(literal)q*.txt'": 'q*.txt',
  "ls-files -- 'q\\*.txt'": 'q*.txt',
  "ls-files -- ':(icase)k/a.txt'": 'K/A.TXT',
  "ls-files -- a.txt ':!a.txt'": '',
  "ls-files -- ':(top)' ':(exclude,glob)**/a.txt'": 'K/A.TXT b.md d/b.md q*.txt q1.txt',
  "ls-files -o -- ':!u/v'": 'new.txt u/n.txt',
  "ls-files -m -- ':!d'": 'K/A.TXT a.txt b.md',
  "grep -l two -- ':!d'": 'K/A.TXT a.txt b.md',
  "grep -l two ':!d' ':!*.md'": 'K/A.TXT a.txt',
  "grep -l one HEAD -- d ':!d/e'": 'HEAD:d/a.txt HEAD:d/b.md',
  "diff --name-only -- ':!d'": 'K/A.TXT a.txt b.md',
  "diff --name-only ':!d' ':!K'": 'a.txt b.md',
  "diff --name-only HEAD -- '*.txt' ':!d/e'": 'a.txt d/a.txt',
  "diff-files --name-only ':!d'": 'K/A.TXT a.txt b.md',
  "diff-index --name-only HEAD ':!d'": 'K/A.TXT a.txt b.md',
  "diff-tree -r --root --name-only --no-commit-id HEAD ':!*.txt'": 'K/A.TXT b.md d/b.md',
  "log --format=%s --name-only ':!d' ':!q*'": 'one K/A.TXT a.txt b.md',
  "show --format= --name-only HEAD ':!*.txt'": 'K/A.TXT b.md d/b.md',
  "rev-list --count HEAD ':!d'": '1',
  "shortlog -s HEAD ':!d'": '1 A',
  "status --short ':!d'": 'M K/A.TXT M a.txt M b.md ?? new.txt ?? u/',
  "status --short -- ':!u/v'": 'M K/A.TXT M a.txt M b.md M d/a.txt M d/e/a.txt ?? new.txt ?? u/',
  "status --short -- ':!u/n.txt' ':!u/v'":
    'M K/A.TXT M a.txt M b.md M d/a.txt M d/e/a.txt ?? new.txt',
  "status --short -- '*.md'": 'M b.md ?? u/v/n.md',
}

// The same from its folder `d`.
const BELOW: Record<string, string> = {
  "ls-files -- ':!e'": 'a.txt b.md',
  "ls-files -- ':/' ':!e'": '../K/A.TXT ../a.txt ../b.md a.txt b.md ../q*.txt ../q1.txt',
  "ls-files -- ':!/d/e'": 'a.txt b.md',
  "ls-files -- ':'": 'a.txt b.md e/a.txt',
  "grep -l two -- ':!e'": 'a.txt',
  "diff --name-only -- ':!e'": 'K/A.TXT a.txt b.md d/a.txt',
  "diff --name-only -- ':!/a.txt'": 'K/A.TXT b.md d/a.txt d/e/a.txt',
  "log --format=%s --name-only -- ':!e' ':!../q*'": 'one K/A.TXT a.txt b.md d/a.txt d/b.md',
  "status --short -- ':!../u' ':!../K'": 'M ../a.txt M ../b.md M a.txt M e/a.txt ?? ../new.txt',
}

const REFUSED: Record<string, Answer> = {
  "log ':!nosuch'": [128, '', ambiguous(':!nosuch')],
  "diff ':!nosuch'": [128, '', ambiguous(':!nosuch')],
  "grep one ':!nosuch'": [128, '', ambiguous(':!nosuch')],
  "show ':!nosuch'": [128, '', ambiguous(':!nosuch')],
  "log a.txt ':!nosuch'": [
    128,
    '',
    "fatal: :!nosuch: no such path in the working tree.\nUse 'git <command> -- <path>...' to specify paths that do not exist locally.\n",
  ],
  "log ':/nosuch'": [128, '', ambiguous(':/nosuch')],
  "log ':(nosuch)d'": [128, '', "fatal: Invalid pathspec magic 'nosuch' in ':(nosuch)d'\n"],
  "ls-files -- ':@d'": [128, '', "fatal: Unimplemented pathspec magic '@' in ':@d'\n"],
  "ls-files -- ':(exclude'": [
    128,
    '',
    "fatal: Missing ')' at the end of pathspec magic in ':(exclude'\n",
  ],
  "ls-files -- ':(glob,literal)d'": [
    128,
    '',
    "fatal: :(glob,literal)d: 'literal' and 'glob' are incompatible\n",
  ],
  "ls-files -- ':!../x'": [128, '', "fatal: :!../x: '../x' is outside repository at '/repo'\n"],
  "ls-files --error-unmatch a.txt nosuch 'x*' ':!b.md'": [
    1,
    'a.txt',
    "error: pathspec 'nosuch' did not match any file(s) known to git\nerror: pathspec 'x*' did not match any file(s) known to git\nDid you forget to 'git add'?\n",
  ],
  "ls-tree HEAD ':!d'": [
    128,
    '',
    "fatal: :!d: pathspec magic not supported by this command: 'exclude' (mnemonic: '!')\n",
  ],
  "ls-tree HEAD ':(icase,glob)d'": [
    128,
    '',
    "fatal: :(icase,glob)d: pathspec magic not supported by this command: 'glob', 'icase'\n",
  ],
  "check-ignore ':!d'": [
    128,
    '',
    "fatal: :!d: pathspec magic not supported by this command: 'exclude' (mnemonic: '!')\n",
  ],
}

// The line, its answer, what it leaves staged and what differs from that.
const ALL_STAGED = `${FOLDERS} && git add -A`
// A folder whose name is a pattern, beside one that pattern matches.
const STARRED = `
git init -q -b main /repo && cd /repo && mkdir 'a*' ab &&
echo one > 'a*/x.txt' && echo one > ab/x.txt &&
git add . && git commit -qm one &&
echo two > 'a*/x.txt' && echo two > ab/x.txt
`.trim()
const WRITES: [string, string, Answer, string, string][] = [
  ...[
    ['add .', 'M a*/x.txt'],
    ["add '*.txt'", 'M a*/x.txt'],
    ["add -u ':(glob)**/*.txt'", 'M a*/x.txt'],
    ['restore .', ''],
    ["restore '*.txt'", ''],
    ["checkout -- ':(icase)X.TXT'", ''],
    ["rm -qf '*.txt'", 'D a*/x.txt'],
  ].map(([line = '', staged = '']): [string, string, Answer, string, string] => [
    STARRED,
    `-C 'a*' ${line}`,
    [0, '', ''],
    staged,
    'ab/x.txt',
  ]),
  [
    FOLDERS,
    "add -- ':!d'",
    [0, '', ''],
    'M K/A.TXT M a.txt M b.md A new.txt A u/n.txt A u/v/n.md',
    'd/a.txt d/e/a.txt',
  ],
  [
    FOLDERS,
    "add . ':!u' ':!*.md'",
    [0, '', ''],
    'M K/A.TXT M a.txt M d/a.txt M d/e/a.txt A new.txt',
    'b.md',
  ],
  [
    FOLDERS,
    "add '*.txt'",
    [0, '', ''],
    'M a.txt M d/a.txt M d/e/a.txt A new.txt A u/n.txt',
    'K/A.TXT b.md',
  ],
  [FOLDERS, "add -u ':!d'", [0, '', ''], 'M K/A.TXT M a.txt M b.md', 'd/a.txt d/e/a.txt'],
  [
    FOLDERS,
    "add -A -- u ':!u/v'",
    [0, '', ''],
    'A u/n.txt',
    'K/A.TXT a.txt b.md d/a.txt d/e/a.txt',
  ],
  [
    FOLDERS,
    "add a.txt 'x*'",
    [128, '', "fatal: pathspec 'x*' did not match any files\n"],
    '',
    'K/A.TXT a.txt b.md d/a.txt d/e/a.txt',
  ],
  [
    FOLDERS,
    "add ':(glob)nosuch'",
    [128, '', "fatal: pathspec ':(glob)nosuch' did not match any files\n"],
    '',
    'K/A.TXT a.txt b.md d/a.txt d/e/a.txt',
  ],
  [
    FOLDERS,
    'add -u u',
    [128, '', "error: pathspec 'u' did not match any file(s) known to git\n"],
    '',
    'K/A.TXT a.txt b.md d/a.txt d/e/a.txt',
  ],
  [
    FOLDERS,
    "add -u 'u*'",
    [128, '', "fatal: pathspec 'u*' did not match any files\n"],
    '',
    'K/A.TXT a.txt b.md d/a.txt d/e/a.txt',
  ],
  [
    FOLDERS,
    "rm -q --cached '*.txt'",
    [0, '', ''],
    'D a.txt D d/a.txt D d/e/a.txt D q*.txt D q1.txt',
    'K/A.TXT b.md',
  ],
  [
    FOLDERS,
    "rm -r -q --cached -- ':!d'",
    [0, '', ''],
    'D K/A.TXT D a.txt D b.md D q*.txt D q1.txt',
    'd/a.txt d/e/a.txt',
  ],
  [
    FOLDERS,
    "rm --cached -- ':!d'",
    [128, '', "fatal: not removing '.' recursively without -r\n"],
    '',
    'K/A.TXT a.txt b.md d/a.txt d/e/a.txt',
  ],
  [
    FOLDERS,
    "rm --cached ':/d'",
    [128, '', "fatal: not removing ':/d' recursively without -r\n"],
    '',
    'K/A.TXT a.txt b.md d/a.txt d/e/a.txt',
  ],
  [
    FOLDERS,
    "rm --cached 'd/*'",
    [0, "rm 'd/a.txt' rm 'd/b.md' rm 'd/e/a.txt'", ''],
    'D d/a.txt D d/b.md D d/e/a.txt',
    'K/A.TXT a.txt b.md',
  ],
  [
    FOLDERS,
    "rm --cached 'x*'",
    [128, '', "fatal: pathspec 'x*' did not match any files\n"],
    '',
    'K/A.TXT a.txt b.md d/a.txt d/e/a.txt',
  ],
  [FOLDERS, "checkout -- ':!d'", [0, '', ''], '', 'd/a.txt d/e/a.txt'],
  [
    FOLDERS,
    "checkout -- nosuch a.txt 'x*' ':!d'",
    [
      1,
      '',
      "error: pathspec 'nosuch' did not match any file(s) known to git\nerror: pathspec 'x*' did not match any file(s) known to git\n",
    ],
    '',
    'K/A.TXT a.txt b.md d/a.txt d/e/a.txt',
  ],
  [
    FOLDERS,
    "checkout -- nosuch ':!d'",
    [
      1,
      '',
      "error: pathspec 'nosuch' did not match any file(s) known to git\nerror: pathspec ':!d' did not match any file(s) known to git\n",
    ],
    '',
    'K/A.TXT a.txt b.md d/a.txt d/e/a.txt',
  ],
  [FOLDERS, "restore ':!K'", [0, '', ''], '', 'K/A.TXT'],
  [
    FOLDERS,
    "restore '*.md' 'x*'",
    [1, '', "error: pathspec 'x*' did not match any file(s) known to git\n"],
    '',
    'K/A.TXT a.txt b.md d/a.txt d/e/a.txt',
  ],
  [ALL_STAGED, "reset -q -- ':!d'", [0, '', ''], 'M d/a.txt M d/e/a.txt', 'K/A.TXT a.txt b.md'],
  [
    ALL_STAGED,
    "reset -q '*.txt' nosuch",
    [0, '', ''],
    'M K/A.TXT M b.md A u/v/n.md',
    'a.txt d/a.txt d/e/a.txt',
  ],
  [
    ALL_STAGED,
    'reset -q HEAD a.txt',
    [0, '', ''],
    'M K/A.TXT M b.md M d/a.txt M d/e/a.txt A new.txt A u/n.txt A u/v/n.md',
    'a.txt',
  ],
  [
    ALL_STAGED,
    'reset -q nosuch a.txt',
    [128, '', ambiguous('nosuch')],
    'M K/A.TXT M a.txt M b.md M d/a.txt M d/e/a.txt A new.txt A u/n.txt A u/v/n.md',
    '',
  ],
  [
    ALL_STAGED,
    'reset -q nosuch -- a.txt',
    [128, '', "fatal: Failed to resolve 'nosuch' as a valid tree.\n"],
    'M K/A.TXT M a.txt M b.md M d/a.txt M d/e/a.txt A new.txt A u/n.txt A u/v/n.md',
    '',
  ],
]

it('reads pathspec magic on the reading verbs', async () => {
  await tells(FOLDERS, READS)
})

it('reads an exclusion from the folder the line runs in', async () => {
  await tells(FOLDERS, BELOW, '/repo/d')
})

it('refuses magic it cannot read', async () => {
  await tells(FOLDERS, REFUSED)
})

it.each(WRITES)(
  'reads pathspec magic on a writing verb: %#',
  async (setup, line, answer, staged, left) => {
    expect(await written(setup, line)).toEqual([answer, staged, left])
  },
)
