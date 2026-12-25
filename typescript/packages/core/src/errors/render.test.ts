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

import { describe, expect, it } from 'vitest'
import {
  dotWalkError,
  ebadf,
  edquot,
  efbig,
  eisdir,
  enoent,
  enotdir,
  enotempty,
  enotsup,
  exdev,
  fsStrerror,
} from './fs.ts'
import { formatFsError, fsErrorLine, revoiceFsErrorLine } from './render.ts'
import { CycleError } from '../utils/path.ts'
import { FaultRAM } from '../test-utils.ts'
import { MountMode } from '../types.ts'
import { Workspace } from '../workspace/workspace/workspace.ts'

const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)
const ENOENT = 'No such file or directory'
const NOPE = '/data/nope.txt'
const SUB = '/data/sub'
const FILE = '/data/a.txt/x'
const QUOTED = { virtual: "/data/it's.txt", rawPath: "it's.txt" }
const EMPTY = { virtual: '/data', rawPath: '' }

describe('fsErrorLine', () => {
  // The errno is the backend's; the step and the quoting are the command's.
  // An empty rawPath is the operand as typed.
  it.each([
    ['head', NOPE, enoent, `cannot open '${NOPE}' for reading`],
    ['tail', NOPE, enoent, `cannot open '${NOPE}' for reading`],
    ['fmt', NOPE, enoent, `cannot open '${NOPE}' for reading`],
    ['split', NOPE, enoent, `cannot open '${NOPE}' for reading`],
    ['csplit', NOPE, enoent, `cannot open '${NOPE}' for reading`],
    ['tac', NOPE, enoent, `failed to open '${NOPE}' for reading`],
    ['truncate', NOPE, enoent, `cannot open '${NOPE}' for writing`],
    ['stat', NOPE, enoent, `cannot statx '${NOPE}'`],
    ['sed', NOPE, enoent, `can't read ${NOPE}`],
    ['uniq', NOPE, enoent, NOPE],
    ['head', QUOTED, enoent, `cannot open "it's.txt" for reading`],
    ['stat', QUOTED, enoent, `cannot statx "it's.txt"`],
    ['sed', QUOTED, enoent, "can't read it's.txt"],
    ['stat', '/data/a\tb', enoent, "cannot statx '/data/a'$'\\t''b'"],
    ['tail', '', enoent, "cannot open '' for reading"],
    ['tac', EMPTY, enoent, "failed to open '' for reading"],
    ['cat', EMPTY, enoent, "''"],
    ['head', SUB, eisdir, `error reading '${SUB}'`],
    ['tail', SUB, eisdir, `error reading '${SUB}'`],
    ['uniq', SUB, eisdir, `error reading '${SUB}'`],
    ['tac', SUB, eisdir, `${SUB}: read error`],
    ['tac', '/data/a b', eisdir, "'/data/a b': read error"],
    ['tac', '/data/c:d', eisdir, "'/data/c:d': read error"],
    ['tsort', SUB, eisdir, `${SUB}: read error`],
    ['sed', SUB, eisdir, `read error on ${SUB}`],
    ['truncate', SUB, eisdir, `cannot open '${SUB}' for writing`],
    ['stat', SUB, eisdir, `cannot statx '${SUB}'`],
    ['fmt', FILE, efbig, FILE],
    ['base64', SUB, eisdir, SUB],
    ['tac', FILE, enotdir, `failed to open '${FILE}' for reading`],
    ['stat', FILE, enotdir, `cannot statx '${FILE}'`],
    ['truncate', FILE, enotdir, `cannot open '${FILE}' for writing`],
    ['tail', '-', ebadf, "error reading 'standard input'"],
    ['tac', '-', ebadf, "'standard input': read error"],
  ] as const)('%s names its own failed step (%#)', (cmd, operand, make, step) => {
    const err = make(operand)
    expect(fsErrorLine(cmd, operand, err)).toBe(`${cmd}: ${step}: ${String(fsStrerror(err))}\n`)
  })

  it.each([eisdir, ebadf])('fmt reports unreadable stdin without naming it (%#)', (make) => {
    expect(fsErrorLine('fmt', '-', make('-'))).toBe('fmt: read error\n')
  })

  it.each(['wc', 'du'])('%s vets the empty name', (cmd) => {
    expect(fsErrorLine(cmd, '', enoent(''))).toBe(`${cmd}: invalid zero-length file name\n`)
  })
})

describe('formatFsError', () => {
  // A filesystem error is the operand's line; anything else is the
  // command's prefix and the error's own words, never doubled.
  it.each([
    ['cat', enoent('/b/x'), `/b/x: ${ENOENT}`],
    ['ls', enoent('/b/x'), `cannot access '/b/x': ${ENOENT}`],
    ['head', enoent('/b/x'), `cannot open '/b/x' for reading: ${ENOENT}`],
    ['stat', enoent('/b/x'), `cannot statx '/b/x': ${ENOENT}`],
    ['cat', dotWalkError('', 'ENOENT'), `'': ${ENOENT}`],
    ['mv', enotsup('email', 'unlink', '/m'), '/m: Operation not supported'],
    ['cat', efbig('/r'), '/r: File too large'],
    ['head', efbig('/r'), "error reading '/r': File too large"],
    ['tail', efbig('/r'), "error reading '/r': File too large"],
    ['tee', edquot('/q'), '/q: Disk quota exceeded'],
    ['rmdir', enotempty('/d'), "failed to remove '/d': Directory not empty"],
    ['mv', exdev('/d'), '/d: Invalid cross-device link'],
    ['cat', new CycleError('/l'), '/l: Too many levels of symbolic links'],
    ['slack', new Error('API error'), 'API error'],
    ['slack', 'boom', 'boom'],
    ['uniq', new Error("uniq: invalid count: '2'"), "invalid count: '2'"],
  ])('%s says %j', (cmd, err, words) => {
    expect(decode(formatFsError(cmd, err))).toBe(`${cmd}: ${words}\n`)
  })

  it('spells the operand the caller passes', () => {
    const typed = [{ virtual: '/a/x.txt', rawPath: 'x.txt' }]
    expect(decode(formatFsError('diff', enoent('/a/x.txt'), typed))).toBe(
      `diff: x.txt: ${ENOENT}\n`,
    )
  })
})

describe('revoiceFsErrorLine', () => {
  // A line that is cat's own for the operand is said again from its
  // strerror; one about another path only has its prefix swapped.
  it.each([
    [
      'cat: /b/nope: No such file or directory',
      "sed: can't read /b/nope: No such file or directory",
    ],
    ["cat: '/b/a b': Is a directory", 'sed: read error on /b/a b: Is a directory'],
    ['cat: /b/other: No such file or directory', 'sed: /b/other: No such file or directory'],
    ['unrelated', 'unrelated'],
  ])('revoices %j in the real command voice', (line, said) => {
    const operand = line.includes('a b') ? '/b/a b' : '/b/nope'
    expect(revoiceFsErrorLine(line, 'cat', 'sed', operand)).toBe(said)
  })
})

// Outputs from GNU coreutils 9.7 and the tools each row names
// (debian:stable-slim) run as an unprivileged user, each line in a fresh
// directory after a chmod that makes its refusals; here the mount refuses the
// same calls instead. Mirrors test_render.py.
it.each([
  [
    [['read', '/f', 'EACCES']],
    'printf a > f; cat f; echo rc=$?',
    'rc=1\n',
    'cat: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    'printf a > f; printf b > g; cat f g; echo rc=$?',
    'brc=1\n',
    'cat: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; head f; echo rc=$?",
    'rc=1\n',
    "head: cannot open 'f' for reading: Permission denied\n",
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; tail f; echo rc=$?",
    'rc=1\n',
    "tail: cannot open 'f' for reading: Permission denied\n",
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; wc f; echo rc=$?",
    'rc=1\n',
    'wc: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; sort f; echo rc=$?",
    'rc=2\n',
    'sort: cannot read: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; grep a f; echo rc=$?",
    'rc=2\n',
    'grep: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; md5sum f; echo rc=$?",
    'rc=1\n',
    'md5sum: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; sed p f; echo rc=$?",
    'rc=2\n',
    "sed: can't read f: Permission denied\n",
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; od f; echo rc=$?",
    'rc=1\n',
    'od: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; tac f; echo rc=$?",
    'rc=1\n',
    "tac: failed to open 'f' for reading: Permission denied\n",
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; cut -c1 f; echo rc=$?",
    'rc=1\n',
    'cut: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; nl f; echo rc=$?",
    'rc=1\n',
    'nl: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; printf 'a\\n' > g; cmp f g; echo rc=$?",
    'rc=2\n',
    'cmp: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; printf 'a\\n' > g; diff f g; echo rc=$?",
    'rc=2\n',
    'diff: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; awk 1 f; echo rc=$?",
    'rc=2\n',
    'awk: cannot open "f" (Permission denied)\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; jq . f; echo rc=$?",
    'rc=2\n',
    'jq: error: Could not open file f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; rg a f; echo rc=$?",
    'rc=2\n',
    'rg: f: Permission denied (os error 13)\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; zgrep a f; echo rc=$?",
    'rc=2\n',
    'gzip: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; gzip -d f; echo rc=$?",
    'rc=1\n',
    'gzip: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; gunzip -c f; echo rc=$?",
    'rc=1\n',
    'gzip: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; zcat f; echo rc=$?",
    'rc=1\n',
    'gzip: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; gzip -c f; echo rc=$?",
    'rc=1\n',
    'gzip: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; tar -tf f; echo rc=$?",
    'rc=2\n',
    'tar: f: Cannot open: Permission denied\ntar: Error is not recoverable: exiting now\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; tar -cf x.tar f; echo rc=$?",
    'rc=2\n',
    'tar: f: Cannot open: Permission denied\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; base64 f; echo rc=$?",
    'rc=1\n',
    'base64: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; strings f; echo rc=$?",
    'rc=1\n',
    'strings: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; comm f f; echo rc=$?",
    'rc=1\n',
    'comm: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; join f f; echo rc=$?",
    'rc=1\n',
    'join: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; paste f; echo rc=$?",
    'rc=1\n',
    'paste: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; uniq f; echo rc=$?",
    'rc=1\n',
    'uniq: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; fold f; echo rc=$?",
    'rc=1\n',
    'fold: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; fmt f; echo rc=$?",
    'rc=1\n',
    "fmt: cannot open 'f' for reading: Permission denied\n",
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; expand f; echo rc=$?",
    'rc=1\n',
    'expand: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; rev f; echo rc=$?",
    'rc=1\n',
    'rev: cannot open f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; shuf f; echo rc=$?",
    'rc=1\n',
    'shuf: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; split f; echo rc=$?",
    'rc=1\n',
    "split: cannot open 'f' for reading: Permission denied\n",
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; column f; echo rc=$?",
    'rc=1\n',
    'column: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; look a f; echo rc=$?",
    'rc=1\n',
    'look: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; iconv -f utf-8 f; echo rc=$?",
    'rc=1\n',
    "iconv: cannot open input file `f': Permission denied\n",
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; hexdump f; echo rc=$?",
    'rc=1\n',
    'hexdump: f: Permission denied\nhexdump: all input file arguments failed\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; tsort f; echo rc=$?",
    'rc=1\n',
    'tsort: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; csplit f 1; echo rc=$?",
    'rc=1\n',
    "csplit: cannot open 'f' for reading: Permission denied\n",
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; fgrep a f; echo rc=$?",
    'rc=2\n',
    'grep: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; egrep a f; echo rc=$?",
    'rc=2\n',
    'grep: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; grep -c a f; echo rc=$?",
    'rc=2\n',
    'grep: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; grep -q a f; echo q=$?; echo rc=$?",
    'q=2\nrc=0\n',
    'grep: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; cmp f -; echo rc=$?",
    'rc=2\n',
    'cmp: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff f -; echo rc=$?",
    'rc=2\n',
    'diff: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; sort -c f; echo rc=$?",
    'rc=2\n',
    'sort: open failed: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; sort -m f f; echo rc=$?",
    'rc=2\n',
    'sort: cannot read: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; head -c1 f; echo rc=$?",
    'rc=1\n',
    "head: cannot open 'f' for reading: Permission denied\n",
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; tail -c1 f; echo rc=$?",
    'rc=1\n',
    "tail: cannot open 'f' for reading: Permission denied\n",
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; cat -n f; echo rc=$?",
    'rc=1\n',
    'cat: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; split -l1 f; echo rc=$?",
    'rc=1\n',
    "split: cannot open 'f' for reading: Permission denied\n",
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; md5sum -c f; echo rc=$?",
    'rc=1\n',
    'md5sum: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; patch -i f; echo rc=$?",
    'rc=2\n',
    "patch: **** Can't open patch file f : Permission denied\n",
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; sed -n 1p f; echo rc=$?",
    'rc=2\n',
    "sed: can't read f: Permission denied\n",
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; awk -f f; echo rc=$?",
    'rc=2\n',
    'awk: cannot open "f" (Permission denied)\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; sed -f f; echo rc=$?",
    'rc=4\n',
    "sed: couldn't open file f: Permission denied\n",
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; grep -f f x; echo rc=$?",
    'rc=2\n',
    'grep: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; jq -f f; echo rc=$?",
    'rc=2\n',
    'jq: Could not open f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; xargs -a f echo; echo rc=$?",
    'rc=1\n',
    "xargs: Cannot open input file 'f': Permission denied\n",
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; join f /dev/null; echo rc=$?",
    'rc=1\n',
    'join: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; cmp f f; echo rc=$?",
    'rc=2\n',
    'cmp: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/d/f', 'EACCES']],
    'mkdir d; printf a > d/f; printf b > d/g; head -c1 d/f d/g; echo rc=$?',
    '==> d/g <==\nbrc=1\n',
    "head: cannot open 'd/f' for reading: Permission denied\n",
    0,
  ],
  [
    [['read', '/d/f', 'EACCES']],
    'mkdir d; printf a > d/f; printf b > d/g; tail -c1 d/f d/g; echo rc=$?',
    '==> d/g <==\nbrc=1\n',
    "tail: cannot open 'd/f' for reading: Permission denied\n",
    0,
  ],
  [
    [['read', '/d/f', 'EACCES']],
    'mkdir d; printf a > d/f; printf b > d/g; md5sum d/*; echo rc=$?',
    '92eb5ffee6ae2fec3ad71c777531578f  d/g\nrc=1\n',
    'md5sum: d/f: Permission denied\n',
    0,
  ],
  [
    [['read', '/d/f', 'EACCES']],
    'mkdir d; printf a > d/f; printf b > d/g; cat d/f d/g; echo rc=$?',
    'brc=1\n',
    'cat: d/f: Permission denied\n',
    0,
  ],
  [
    [
      ['stat', '/d/f', 'EACCES'],
      ['read', '/d/f', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; cat d/f; echo rc=$?',
    'rc=1\n',
    'cat: d/f: Permission denied\n',
    0,
  ],
  [
    [
      ['stat', '/d/f', 'EACCES'],
      ['read', '/d/f', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; wc d/f; echo rc=$?',
    'rc=1\n',
    'wc: d/f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; printf 'b\\n' > g; awk 1 f g; echo rc=$?",
    'rc=2\n',
    'awk: cannot open "f" (Permission denied)\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; printf 'b\\n' > g; grep -H . f g; echo rc=$?",
    'g:b\nrc=2\n',
    'grep: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; printf 'b\\n' > g; paste f g; echo rc=$?",
    'rc=1\n',
    'paste: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; printf 'b\\n' > g; join f g; echo rc=$?",
    'rc=1\n',
    'join: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; printf 'b\\n' > g; comm f g; echo rc=$?",
    'rc=1\n',
    'comm: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; printf 'b\\n' > g; nl f g; echo rc=$?",
    '     1\tb\nrc=1\n',
    'nl: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; printf 'b\\n' > g; tac f g; echo rc=$?",
    'b\nrc=1\n',
    "tac: failed to open 'f' for reading: Permission denied\n",
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; printf 'b\\n' > g; sha1sum f g; echo rc=$?",
    '89e6c98d92887913cadf06b2adb97f26cde4849b  g\nrc=1\n',
    'sha1sum: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; printf 'b\\n' > g; base64 f; echo rc=$?",
    'rc=1\n',
    'base64: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; csplit f 1; echo rc=$?",
    'rc=1\n',
    "csplit: cannot open 'f' for reading: Permission denied\n",
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; shuf -n1 f; echo rc=$?",
    'rc=1\n',
    'shuf: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; printf 'b\\n' > g; cmp g f; echo rc=$?",
    'rc=2\n',
    'cmp: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; printf 'b\\n' > g; diff g f; echo rc=$?",
    'rc=2\n',
    'diff: f: Permission denied\n',
    0,
  ],
] as const)('refuses %j for %s as GNU does', async (faults, line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new FaultRAM(faults) }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data')
    const io = await ws.shell(line)
    const dec = new TextDecoder()
    expect([dec.decode(io.stdout), dec.decode(io.stderr), io.exitCode]).toEqual([
      stdout,
      stderr,
      status,
    ])
  } finally {
    await ws.close()
  }
})
