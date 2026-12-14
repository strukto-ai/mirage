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

import { expect, it } from 'vitest'
import { MountMode } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { lineFacts } from '../../../workspace/lookup/constants.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { FaultRAM } from '../../../test-utils.ts'

class TrackedInput extends RAMVFS {
  closed = false

  override async *read(): AsyncGenerator<Uint8Array> {
    try {
      yield await Promise.resolve(new TextEncoder().encode('first'))
      throw new Error('skipped input read past its first chunk')
    } finally {
      this.closed = true
    }
  }
}

it.each(['gzip f.gz', 'gunzip f', 'bzip2 f.bz2', 'xz f.xz', 'xz f'])(
  'closes the skipped input in %s',
  async (line) => {
    const files = new TrackedInput()
    const ws = new Workspace({ '/data': files }, { mode: MountMode.WRITE })
    try {
      await ws.shell('cd /data && touch f f.gz f.bz2 f.xz')
      await ws.shell(line)
      expect(files.closed).toBe(true)
    } finally {
      await ws.close()
    }
  },
)

it.each([
  [['xz', '-t', '/d/a'], false],
  [['xz', '-t', '-z', '/d/a'], true],
  [['xz', '-z', '-t', '/d/a'], false],
  [['xz', '-t', '-d', '/d/a'], true],
  [['xz', '-c', '-t', '-z', '/d/a'], false],
  [['bzip2', '-t', '-z', '/d/a'], true],
  [['bzip2', '-z', '-t', '/d/a'], false],
])('the last mode decides whether %j writes', (words, writes) => {
  expect(lineFacts(words[0] ?? '', words, '/').writes).toBe(writes)
})

// Outputs from gzip 1.13, bzip2 1.0.8 and xz 5.8.1 (debian:stable-slim), each
// line in a fresh directory. Mirrors test_compressor.py.
it.each([
  [
    'gzip -Y f; echo rc=$?',
    'rc=1\n',
    "gzip: invalid option -- 'Y'\nTry `gzip --help' for more information.\n",
    0,
  ],
  [
    'gzip --bogus f; echo rc=$?',
    'rc=1\n',
    "gzip: unrecognized option '--bogus'\nTry `gzip --help' for more information.\n",
    0,
  ],
  [
    'gzip -S; echo rc=$?',
    'rc=1\n',
    "gzip: option requires an argument -- 'S'\nTry `gzip --help' for more information.\n",
    0,
  ],
  [
    'gunzip --bogus f; echo rc=$?',
    'rc=1\n',
    "gzip: unrecognized option '--bogus'\nTry `gzip --help' for more information.\n",
    0,
  ],
  [
    'gunzip -Y f; echo rc=$?',
    'rc=1\n',
    "gzip: invalid option -- 'Y'\nTry `gzip --help' for more information.\n",
    0,
  ],
  [
    'zcat --bogus f; echo rc=$?',
    'rc=1\n',
    "gzip: unrecognized option '--bogus'\nTry `gzip --help' for more information.\n",
    0,
  ],
  [
    'zcat -Y; echo rc=$?',
    'rc=1\n',
    "gzip: invalid option -- 'Y'\nTry `gzip --help' for more information.\n",
    0,
  ],
  [
    'gzip --suffix; echo rc=$?',
    'rc=1\n',
    "gzip: option '--suffix' requires an argument\nTry `gzip --help' for more information.\n",
    0,
  ],
  [
    'printf x > a.txt; gzip --s a.txt; echo rc=$?',
    'rc=1\n',
    "gzip: option '--s' is ambiguous; possibilities: '--stdout' '--silent' '--synchronous' '--suffix'\nTry `gzip --help' for more information.\n",
    0,
  ],
  [
    'printf x > a.txt; gunzip --s a.txt; echo rc=$?',
    'rc=1\n',
    "gzip: option '--s' is ambiguous; possibilities: '--stdout' '--silent' '--synchronous' '--suffix'\nTry `gzip --help' for more information.\n",
    0,
  ],
  ["printf 'hello\\n' > f; gzip f; ls; gzip -d f.gz; cat f", 'f.gz\nhello\n', '', 0],
  ["printf 'hello\\n' > f; gzip -c f | gzip -d", 'hello\n', '', 0],
  ["printf 'hello\\n' > f; gzip -c f > g.gz; ls", 'f\ng.gz\n', '', 0],
  ["printf 'hello\\n' > f; printf 'x\\n' > g; gzip -c f g | gzip -dc", 'hello\nx\n', '', 0],
  [
    "printf 'hello\\n' > f; gzip f; gzip f.gz; echo rc=$?",
    'rc=0\n',
    'gzip: f.gz already has .gz suffix -- unchanged\n',
    0,
  ],
  ["printf 'hello\\n' > f; gzip -f f; gzip -f f.gz; echo rc=$?; ls", 'rc=0\nf.gz.gz\n', '', 0],
  ['mkdir d; gzip d; echo rc=$?', 'rc=2\n', 'gzip: d is a directory -- ignored\n', 0],
  [
    "printf 'hello\\n' > f; ln -s f l; gzip l; echo rc=$?",
    'rc=1\n',
    'gzip: l: Too many levels of symbolic links\n',
    0,
  ],
  ["printf 'hello\\n' > f; ln -s f l; gzip -f l; echo rc=$?; ls", 'rc=0\nf\nl.gz\n', '', 0],
  [
    "printf 'hello\\n' > f; gzip -k f; gzip -k f; echo rc=$?",
    'rc=2\n',
    'gzip: f.gz already exists;\tnot overwritten\n',
    0,
  ],
  ["printf 'hello\\n' > f; gzip -k f; gzip -kf f; echo rc=$?; ls", 'rc=0\nf\nf.gz\n', '', 0],
  ['gzip nope; echo rc=$?', 'rc=1\n', 'gzip: nope: No such file or directory\n', 0],
  [
    "printf 'hello\\n' > f; gzip -v f 2>&1 | sed 's/[0-9.-]*%/N%/'",
    'f:\tN% -- replaced with f.gz\n',
    '',
    0,
  ],
  ["printf 'hello\\n' > f; gzip -q f; echo rc=$?", 'rc=0\n', '', 0],
  ["printf 'hello\\n' > f; gzip -1 f; gunzip -c f.gz", 'hello\n', '', 0],
  ["printf 'hello\\n' > f; gzip --best f; gunzip -c f.gz", 'hello\n', '', 0],
  ["printf 'hello\\n' > f; gzip --fast f; gunzip -c f.gz", 'hello\n', '', 0],
  ["printf 'hello\\n' > f; gzip -S .z f; ls", 'f.z\n', '', 0],
  ["printf 'hello\\n' > f; gzip -S '' f; echo rc=$?", 'rc=1\n', "gzip: invalid suffix ''\n", 0],
  [
    "mkdir -p d/e; printf a > d/x; printf b > d/e/y; gzip -rv d 2>&1 | sed 's/[0-9.-]*%/N%/' | sort; ls -R d",
    'd/e/y:\tN% -- replaced with d/e/y.gz\nd/x:\tN% -- replaced with d/x.gz\nd:\ne\nx.gz\n\nd/e:\ny.gz\n',
    '',
    0,
  ],
  ["printf 'hello\\n' > f; gzip -t f; echo rc=$?", 'rc=1\n', '\ngzip: f: not in gzip format\n', 0],
  ["printf 'hello\\n' > f; gzip f; gzip -t f.gz; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf 'hello\\n' > f; gzip f; gzip -l f.gz | awk 'NR==2{print $1, $2, $4}'",
    '28 6 f\n',
    '',
    0,
  ],
  [
    "printf 'hello\\n' > f; gzip f; gzip -lv f.gz | awk 'NR==2{print $1, $2}'",
    'defla 363a3020\n',
    '',
    0,
  ],
  [
    "printf 'hello\\n' > f; printf 'world\\n' > g; gzip f g; gzip -l f.gz g.gz | awk '{print $NF}'",
    'uncompressed_name\nf\ng\n(totals)\n',
    '',
    0,
  ],
  ["printf 'hello\\n' > f; gzip -n f; gunzip -c f.gz", 'hello\n', '', 0],
  ["printf 'hello\\n' > f; gzip < f | gunzip", 'hello\n', '', 0],
  [
    "printf 'hello\\n' > f; gzip -c f > f.gz; gunzip -c f.gz nope.gz; echo rc=$?",
    'hello\nrc=1\n',
    'gzip: nope.gz: No such file or directory\n',
    0,
  ],
  [
    "printf 'not gzip\\n' > g.gz; gzip -dc g.gz; echo rc=$?",
    'rc=1\n',
    '\ngzip: g.gz: not in gzip format\n',
    0,
  ],
  [
    "printf 'not gzip\\n' > g.gz; gzip -t g.gz; echo rc=$?",
    'rc=1\n',
    '\ngzip: g.gz: not in gzip format\n',
    0,
  ],
  [
    "printf 'not gzip\\n' > g.gz; zcat g.gz; echo rc=$?",
    'rc=1\n',
    '\ngzip: g.gz: not in gzip format\n',
    0,
  ],
  ["printf 'not gzip\\n' > g; zcat -f g", 'not gzip\n', '', 0],
  ["printf 'hello\\n' > f; gzip f; zcat f", 'hello\n', '', 0],
  [
    "printf 'hello\\n' > f; gzip --bogus f; echo rc=$?",
    'rc=1\n',
    "gzip: unrecognized option '--bogus'\nTry `gzip --help' for more information.\n",
    0,
  ],
  ["printf 'hello\\n' > f; bzip2 f; ls; bzip2 -d f.bz2; cat f", 'f.bz2\nhello\n', '', 0],
  ["printf 'hello\\n' > f; bzip2 -c f | bzip2 -d", 'hello\n', '', 0],
  [
    "printf 'hello\\n' > f; bzip2 f; bzip2 f.bz2; echo rc=$?",
    'rc=1\n',
    'bzip2: Input file f.bz2 already has .bz2 suffix.\n',
    0,
  ],
  [
    "printf 'hello\\n' > f; bzip2 -k f; bzip2 -k f; echo rc=$?",
    'rc=1\n',
    'bzip2: Output file f.bz2 already exists.\n',
    0,
  ],
  ["printf 'hello\\n' > f; bzip2 -k f; bzip2 -kf f; echo rc=$?", 'rc=0\n', '', 0],
  [
    'bzip2 nope; echo rc=$?',
    'rc=1\n',
    "bzip2: Can't open input file nope: No such file or directory.\n",
    0,
  ],
  ['mkdir d; bzip2 d; echo rc=$?', 'rc=1\n', 'bzip2: Input file d is a directory.\n', 0],
  [
    "printf 'hello\\n' > f; bzip2 -v f 2>&1 | sed 's/[0-9.]*:1/N:1/; s/[0-9.]* bits/N bits/; s/[0-9.]*% saved/N% saved/; s/[0-9]* in, [0-9]* out/X/'",
    '  f:        N:1, N bits/byte, -N% saved, X.\n',
    '',
    0,
  ],
  [
    "printf 'hello\\n' > f; bzip2 -t f; echo rc=$?",
    'rc=2\n',
    "bzip2: f: bad magic number (file not created by bzip2)\n\nYou can use the `bzip2recover' program to attempt to recover\ndata from undamaged sections of corrupted files.\n\n",
    0,
  ],
  ["printf 'hello\\n' > f; bzip2 -1 f; bunzip2 -c f.bz2", 'hello\n', '', 0],
  ["printf 'hello\\n' > f; bzip2 --best f; bunzip2 -c f.bz2", 'hello\n', '', 0],
  ["printf 'hello\\n' > f; bzip2 < f | bzip2 -d", 'hello\n', '', 0],
  [
    "printf 'hello\\n' > f; bzip2 f; bzip2 -dc f.bz2 nope.bz2; echo rc=$?",
    'hello\nrc=1\n',
    "bzip2: Can't open input file nope.bz2: No such file or directory.\n",
    0,
  ],
  ["printf 'hello\\n' > f; bzip2 -q f; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf 'hello\\n' > f; ln -s f l; bzip2 l; echo rc=$?",
    'rc=1\n',
    'bzip2: Input file l is not a normal file.\n',
    0,
  ],
  ["printf 'hello\\n' > f; xz f; ls; xz -d f.xz; cat f", 'f.xz\nhello\n', '', 0],
  ["printf 'hello\\n' > f; xz -c f | xz -d", 'hello\n', '', 0],
  [
    "printf 'hello\\n' > f; xz f; xz f.xz; echo rc=$?",
    'rc=2\n',
    "xz: f.xz: File already has '.xz' suffix, skipping\n",
    0,
  ],
  ["printf 'hello\\n' > f; xz -k f; xz -k f; echo rc=$?", 'rc=1\n', 'xz: f.xz: File exists\n', 0],
  ["printf 'hello\\n' > f; xz -k f; xz -kf f; echo rc=$?", 'rc=0\n', '', 0],
  ['xz nope; echo rc=$?', 'rc=1\n', 'xz: nope: No such file or directory\n', 0],
  ['mkdir d; xz d; echo rc=$?', 'rc=2\n', 'xz: d: Is a directory, skipping\n', 0],
  [
    "printf 'hello\\n' > f; xz -t f; echo rc=$?",
    'rc=1\n',
    'xz: f: File format not recognized\n',
    0,
  ],
  ["printf 'hello\\n' > f; xz -9 f; unxz -c f.xz", 'hello\n', '', 0],
  ["printf 'hello\\n' > f; xz < f | xz -d", 'hello\n', '', 0],
  ["printf 'hello\\n' > f; xz -q f; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf 'hello\\n' > f; xz f; xz -dc f.xz nope.xz; echo rc=$?",
    'hello\nrc=1\n',
    'xz: nope.xz: No such file or directory\n',
    0,
  ],
  [
    "printf 'hello\\n' > f; ln -s f l; xz l; echo rc=$?",
    'rc=2\n',
    'xz: l: Is a symbolic link, skipping\n',
    0,
  ],
])('answers %s as gzip, bzip2 and xz does', async (line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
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

// Outputs from gzip 1.13 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_gzip.py.
it.each([
  [
    [
      ['write', '/d/f.gz', 'EACCES'],
      ['create', '/d/f.gz', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; gzip d/f; echo rc=$?; ls d',
    'rc=1\nf\n',
    '\ngzip: d/f.gz: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; gzip -c f > g; echo rc=$?",
    'rc=1\n',
    'gzip: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; gzip f; echo rc=$?; ls",
    'rc=1\nf\n',
    'gzip: f: Permission denied\n',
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
