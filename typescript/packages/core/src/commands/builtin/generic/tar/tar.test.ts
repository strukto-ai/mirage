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

// Mirrors python/tests/commands/builtin/generic/tar/test_tar.py.

import { expect, it } from 'vitest'
import { IOResult } from '../../../../io/types.ts'
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { FaultRAM } from '../../../../test-utils.ts'
import { specOf } from '../../../spec/builtins.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { facts, matched, parseFlags } from './tar.ts'

const DEC = new TextDecoder()

async function shell(
  line: string,
  seed: Record<string, Uint8Array>,
): Promise<[number, string, string]> {
  const ws = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    for (const [path, data] of Object.entries(seed)) {
      await ws.shell(`tee ${path} > /dev/null`, { stdin: data })
    }
    const io = await ws.shell(line)
    return [io.exitCode, DEC.decode(io.stdout), DEC.decode(io.stderr)]
  } finally {
    await ws.close()
  }
}

it.each([
  [{ catenate: true }, true],
  [{ diff: true }, false],
  [{ list: true }, false],
  [{ append: true }, true],
  [{ extract: true }, true],
  [{ extract: true, to_stdout: true }, false],
])('reads %j as a line that writes: %s', (flags, writes) => {
  expect(facts(new FlagView(flags, specOf('tar')), []).writes).toBe(writes)
})

it('lists the member a cut short stream reaches', async () => {
  // The stream holds the first header and no data block: GNU lists the
  // member it reached, then stops there without its child's status (tar
  // 1.35, same bytes).
  const cut = new Uint8Array([
    31, 139, 8, 0, 0, 0, 0, 0, 0, 19, 75, 209, 79, 212, 43, 169, 40, 97, 160, 37, 48, 0, 2, 51, 19,
    19, 48, 13, 4, 232, 52, 72, 22, 137, 13, 18, 55, 55, 52, 49, 101, 80, 48, 160, 169, 171, 160,
    160, 180, 184, 36, 177, 8, 104, 37, 61, 236, 26, 132, 32, 35, 53, 39, 39, 159, 107, 160, 93, 49,
    10, 6,
  ])
  const r = await shell('tar -tzf /data/cut.tgz', { '/data/cut.tgz': cut })
  expect(r).toEqual([
    2,
    'd/a.txt\n',
    '\ngzip: stdin: unexpected end of file\n' +
      'tar: Unexpected EOF in archive\n' +
      'tar: Error is not recoverable: exiting now\n',
  ])
})

it('lands every member of a piped extract', async () => {
  const ws = new Workspace({ '/data': [new RAMVFS(), MountMode.WRITE] }, { mode: MountMode.WRITE })
  try {
    const made = await ws.shell(
      'cd /data && for d in $(seq 12); do mkdir -p src/d$d; for f in $(seq 100); do ' +
        'echo $d.$f > src/d$d/f$f; done; done; chmod +x src/d1/f1; mkdir out',
    )
    expect(made.exitCode).toBe(0)
    const r = await ws.shell('tar -cf - -C /data src | tar -xf - -C /data/out')
    expect([r.exitCode, DEC.decode(r.stderr)]).toEqual([0, ''])
    const landed: number[] = []
    for (let d = 1; d <= 12; d++)
      landed.push((await ws.vfs.readdir(`/data/out/src/d${String(d)}`)).length)
    expect(landed).toEqual(Array(12).fill(100))
    expect(DEC.decode((await ws.shell('stat -c %a /data/out/src/d1/f1')).stdout)).toBe('755\n')
  } finally {
    await ws.close()
  }
}, 60_000)

it('streams an archive without a writable root or a dash file', async () => {
  const ws = new Workspace(
    { '/data': [new RAMVFS(), MountMode.WRITE] },
    {
      mode: MountMode.READ,
    },
  )
  await ws.shell('printf hello > /data/a')
  const result = await ws.shell('tar -cvf - -C /data a | tar -xOf -')
  expect(result.exitCode).toBe(0)
  expect(DEC.decode(result.stdout)).toBe('hello')
  expect(DEC.decode(result.stderr)).toBe('a\n')
  expect((await ws.shell('test ! -e /-')).exitCode).toBe(0)
  await ws.close()
})

const SEEDED = "cd /data && printf '1\\n' > a; printf '2\\n' > b; "

const ROWS: [string, string, [number, string, string]][] = [
  [
    'names_lists',
    "printf 'a\\n\\nb\\n' > l; printf 'a\\0b\\0' > n; tar -cf o.tar -T l; tar -tf o.tar; tar -cf n.tar --null -T n; tar -tf n.tar",
    [0, 'a\nb\na\nb\n', ''],
  ],
  ['exclude_list', "printf 'a\\n' > x; tar -cf o.tar -X x a b; tar -tf o.tar", [0, 'b\n', '']],
  [
    'unreadable_exclude_list',
    'tar -cf o.tar -X nope a; echo rc=$?; wc -c < o.tar',
    [
      0,
      'rc=2\n0\n',
      'tar: nope: No such file or directory\ntar: Error is not recoverable: exiting now\n',
    ],
  ],
  ['codec_from_suffix', 'tar -caf o.tgz a; tar -tzf o.tgz', [0, 'a\n', '']],
  [
    'records_time_and_mode',
    "touch -d 2001-02-03T04:05:06Z a; chmod 640 a; tar -cf o.tar a; tar -tvf o.tar | cut -c1-10; tar -tvf o.tar | grep -c '2001-02-03 04:05 a'; tar --mtime=@0 -cf m.tar a; tar -tvf m.tar | grep -c '1970-01-01 00:00 a'",
    [0, '-rw-r-----\n1\n1\n', ''],
  ],
  [
    'append_and_delete',
    'tar -cf o.tar a; tar -rf o.tar b; tar -tf o.tar; tar --delete -f o.tar a; tar -tf o.tar',
    [0, 'a\nb\nb\n', ''],
  ],
  [
    'keep_and_skip_old_files',
    'tar -cf o.tar a; echo KEEP > a; tar -xkf o.tar; echo rc=$?; cat a; tar --skip-old-files -xf o.tar; echo rc=$?; cat a',
    [
      0,
      'rc=2\nKEEP\nrc=0\nKEEP\n',
      'tar: a: Cannot open: File exists\ntar: Exiting with failure status due to previous errors\n',
    ],
  ],
  [
    'transform',
    'tar -cf o.tar a; mkdir o; tar -C o --transform=s/a/z/ -xf o.tar; ls o',
    [0, 'z\n', ''],
  ],
  [
    'exclude_vcs',
    'mkdir .git; echo 1 > .git/c; tar --exclude-vcs -cf o.tar .git a; tar -tf o.tar',
    [0, 'a\n', ''],
  ],
  [
    'extract_gives_the_member_mode_under_the_umask',
    "chmod 755 a; chmod 666 b; mkdir d; tar -cf o.tar a b d; mkdir o; cd o; tar -xf ../o.tar; stat -c '%a %n' a b d; cd ..; mkdir m; cd m; umask 077; tar -xf ../o.tar; stat -c '%a %n' a b d; cd ..; mkdir p; cd p; tar -xpf ../o.tar; stat -c '%a %n' a b d",
    [0, '755 a\n644 b\n755 d\n700 a\n600 b\n700 d\n755 a\n666 b\n755 d\n', ''],
  ],
  [
    'a_later_member_sets_back_an_earlier_mode',
    'chmod 755 a; tar -cf d.tar a; chmod 644 a; tar -rf d.tar a; rm a; tar -xf d.tar; stat -c %a a',
    [0, '644\n', ''],
  ],
]

it.each(ROWS)('tar option %s', async (_name, line, expected) => {
  expect(await shell(SEEDED + line, {})).toEqual(expected)
})

async function mounted(line: string): Promise<[number, string, string]> {
  const ws = new Workspace(
    { '/data/': new RAMVFS(), '/m/': new RAMVFS() },
    { mode: MountMode.WRITE },
  )
  try {
    const io = await ws.shell(line)
    return [io.exitCode, DEC.decode(io.stdout), DEC.decode(io.stderr)]
  } finally {
    await ws.close()
  }
}

it('refuses a mount root on a names list like an operand', async () => {
  const line = "cd /data; printf '/m\\n' > l; tar -cf o.tar -T l; echo rc=$?"
  expect(await mounted(line)).toEqual([
    0,
    'rc=2\n',
    'tar: /m: Cannot open: Device or resource busy\ntar: Error is not recoverable: exiting now\n',
  ])
})

// Outputs from GNU tar 1.35 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_tar.py.
it.each([
  [
    'mkdir d; printf a > d/f; printf b > d/g; tar -cf t.tar -C d f g; tar -tf t.tar',
    'f\ng\n',
    '',
    0,
  ],
  [
    "mkdir d; printf a > d/f; printf b > d/g.log; tar -cf t.tar --exclude='*.log' d; tar -tf t.tar",
    'd/\nd/f\n',
    '',
    0,
  ],
  ['mkdir d; printf a > d/f; tar -cvf t.tar d', 'd/\nd/f\n', '', 0],
  [
    'mkdir d; printf a > d/f; tar -cf t.tar d; printf b > d/f; tar -xkf t.tar; echo rc=$?; cat d/f',
    'rc=2\nb',
    'tar: d/f: Cannot open: File exists\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    'mkdir d; printf a > d/f; tar -cf t.tar d; printf b > d/f; tar -xf t.tar --keep-old-files; echo rc=$?; cat d/f',
    'rc=2\nb',
    'tar: d/f: Cannot open: File exists\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    'mkdir d; printf a > d/f; tar -cf t.tar d; printf b > d/f; tar -xf t.tar --overwrite; cat d/f',
    'a',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; printf b > d/g; tar -cf t.tar d; rm -r d; tar -xf t.tar d/g; ls d',
    'g\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; tar -cf t.tar d; tar -xf t.tar d/nope; echo rc=$?',
    'rc=2\n',
    'tar: d/nope: Not found in archive\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    'mkdir d; printf a > d/f; tar -cf t.tar d; tar -tf t.tar nope; echo rc=$?',
    'rc=2\n',
    'tar: nope: Not found in archive\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  ['printf a > f; tar -cf t.tar f; printf b > g; tar -rf t.tar g; tar -tf t.tar', 'f\ng\n', '', 0],
  [
    'mkdir -p d/e; printf a > d/e/f; tar -cf t.tar d; mkdir x; tar -xf t.tar -C x --strip-components=1; ls -R x',
    'x:\ne\n\nx/e:\nf\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf a > d/e/f; tar -cf t.tar d; mkdir x; tar -xf t.tar -C x --strip-components=5; ls -R x',
    'x:\n',
    '',
    0,
  ],
  ['printf a > f; tar -cf - f | tar -tf -', 'f\n', '', 0],
  ['printf a > f; tar -czf t.tgz f; tar -tzf t.tgz; tar -xzOf t.tgz f', 'f\na', '', 0],
  ['printf a > f; tar -cjf t.tbz f; tar -tjf t.tbz', 'f\n', '', 0],
  ['printf a > f; tar -cJf t.txz f; tar -tJf t.txz', 'f\n', '', 0],
  [
    'printf a > f; tar -caf t.tar.gz f; gzip -t t.tar.gz; echo rc=$?; tar -tf t.tar.gz',
    'rc=0\nf\n',
    '',
    0,
  ],
  ['printf a > f; tar -cf t.tar f; tar -xOf t.tar f', 'a', '', 0],
  [
    'printf a > f; tar -cf t.tar /data/f; tar -tf t.tar',
    'data/f\n',
    "tar: Removing leading `/' from member names\n",
    0,
  ],
  ['printf a > f; tar -cPf t.tar /data/f; tar -tPf t.tar', '/data/f\n', '', 0],
  [
    "printf a > f; ln -s f l; tar -cf t.tar l; tar -tvf t.tar | awk '{print $1, $6, $7, $8}'",
    'lrwxrwxrwx l -> f\n',
    '',
    0,
  ],
  [
    "printf a > f; ln -s f l; tar -chf t.tar l; tar -tvf t.tar | awk '{print $1, $6}'",
    '-rw-r--r-- l\n',
    '',
    0,
  ],
  [
    'printf a > f; printf b > g; tar -cf t.tar f g; tar --delete -f t.tar f; tar -tf t.tar',
    'g\n',
    '',
    0,
  ],
  [
    "printf a > f1; printf b > f2; printf c > g; tar -cf t.tar f1 f2 g; tar -tf t.tar --wildcards 'f*'",
    'f1\nf2\n',
    '',
    0,
  ],
  [
    "printf a > f; printf b > g; printf 'f\\ng\\n' > list; tar -cf t.tar -T list; tar -tf t.tar",
    'f\ng\n',
    '',
    0,
  ],
  [
    "mkdir d; printf a > d/f; printf b > d/g; printf 'd/g\\n' > ex; tar -cf t.tar -X ex d; tar -tf t.tar",
    'd/\nd/f\n',
    '',
    0,
  ],
  [
    'tar -cf t.tar; echo rc=$?',
    'rc=2\n',
    "tar: Cowardly refusing to create an empty archive\nTry 'tar --help' or 'tar --usage' for more information.\n",
    0,
  ],
  [
    'tar -cf t.tar nope; echo rc=$?; tar -tf t.tar; echo rc=$?',
    'rc=2\nrc=0\n',
    'tar: nope: Cannot stat: No such file or directory\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    "printf 'not a tar' > t.tar; tar -tf t.tar; echo rc=$?",
    'rc=2\n',
    'tar: This does not look like a tar archive\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    'printf a > f; tar -cxf t.tar f; echo rc=$?',
    'rc=2\n',
    "tar: You may not specify more than one '-Acdtrux', '--delete' or  '--test-label' option\nTry 'tar --help' or 'tar --usage' for more information.\n",
    0,
  ],
  [
    'printf a > f; tar -f t.tar f; echo rc=$?',
    'rc=2\n',
    "tar: You must specify one of the '-Acdtrux', '--delete' or '--test-label' options\nTry 'tar --help' or 'tar --usage' for more information.\n",
    0,
  ],
  [
    'tar -tf nope.tar; echo rc=$?',
    'rc=2\n',
    'tar: nope.tar: Cannot open: No such file or directory\ntar: Error is not recoverable: exiting now\n',
    0,
  ],
  [
    'printf a > f; tar -cf t.tar f; tar -xf t.tar -C nope; echo rc=$?',
    'rc=2\n',
    'tar: nope: Cannot open: No such file or directory\ntar: Error is not recoverable: exiting now\n',
    0,
  ],
  ['printf a > f; tar -cf t.tar f f; tar -tf t.tar', 'f\nf\n', '', 0],
  ['printf a > f; tar cf t.tar f; tar tf t.tar', 'f\n', '', 0],
  ["printf a > f; tar -cf t.tar --transform 's/f/g/' f; tar -tf t.tar", 'g\n', '', 0],
  ['mkdir d; printf a > d/f; tar -cf t.tar d/; tar -tf t.tar', 'd/\nd/f\n', '', 0],
  ['mkdir d; printf a > d/f; tar -cf t.tar ./d; tar -tf t.tar', './d/\n./d/f\n', '', 0],
  ['mkdir d; printf a > d/f; cd d; tar -cf ../t.tar .; cd ..; tar -tf t.tar', './\n./f\n', '', 0],
  [
    "printf a > f; tar -cf t.tar f; tar -tvf t.tar | awk '{print $1, $3, $6}'",
    '-rw-r--r-- 1 f\n',
    '',
    0,
  ],
  [
    "printf a > f; touch -d '2000-01-02 03:04:05' f; tar -cf t.tar f; TZ=UTC tar -tvf t.tar | awk '{print $4, $5}'",
    '2000-01-02 03:04\n',
    '',
    0,
  ],
  ['printf a > f; tar -cf t.tar f; rm f; tar -xvf t.tar; cat f', 'f\na', '', 0],
  ['printf a > f; tar -cf t.tar f; tar -xf t.tar --to-stdout', 'a', '', 0],
  ['mkdir -p a/b; printf x > a/b/f; tar -cf t.tar a; tar -tf t.tar a/b', 'a/b/\na/b/f\n', '', 0],
  ['printf a > f; tar -cf t.tar f; tar -uf t.tar f; tar -tf t.tar', 'f\n', '', 0],
  ['printf a > f; tar --create --file=t.tar f; tar --list --file=t.tar', 'f\n', '', 0],
  ['printf a > f; tar -cf t.tar f; tar --extract --file=t.tar --verbose', 'f\n', '', 0],
  [
    'mkdir -p /data/tmix/sub && echo m1 | tee /data/tmix/a.txt > /dev/null && echo m2 | tee /data/tmix/b.txt > /dev/null && tar -c -f /data/tmix.tar /data/tmix/a.txt /data/tmix/sub/../b.txt && tar -t -f /data/tmix.tar',
    'data/tmix/a.txt\nb.txt\n',
    "tar: Removing leading `/' from member names\ntar: Removing leading `/' from hard link targets\ntar: Removing leading `/data/tmix/sub/../' from member names\ntar: Removing leading `/data/tmix/sub/../' from hard link targets\n",
    0,
  ],
  [
    'mkdir -p /data/tmix/sub && echo m1 | tee /data/tmix/a.txt > /dev/null && echo m2 | tee /data/tmix/b.txt > /dev/null && tar -c -v -f /data/tmix.tar /data/tmix/a.txt /data/tmix/sub/../b.txt && tar -t -f /data/tmix.tar',
    '/data/tmix/a.txt\n/data/tmix/sub/../b.txt\ndata/tmix/a.txt\nb.txt\n',
    "tar: Removing leading `/' from member names\ntar: Removing leading `/' from hard link targets\ntar: Removing leading `/data/tmix/sub/../' from member names\ntar: Removing leading `/data/tmix/sub/../' from hard link targets\n",
    0,
  ],
  [
    'mkdir -p /data/tord/sub && echo o | tee /data/tord/file.txt > /dev/null && (cd /data/tord/sub && tar -c -f /data/tord.tar missing ../file.txt)',
    '',
    "tar: missing: Cannot stat: No such file or directory\ntar: Removing leading `../' from member names\ntar: Removing leading `../' from hard link targets\ntar: Exiting with failure status due to previous errors\n",
    2,
  ],
  [
    'mkdir -p /data/tord/sub && echo o | tee /data/tord/file.txt > /dev/null && (cd /data/tord/sub && tar -c -v -f /data/tord.tar missing ../file.txt)',
    '../file.txt\n',
    "tar: missing: Cannot stat: No such file or directory\ntar: Removing leading `../' from member names\ntar: Removing leading `../' from hard link targets\ntar: Exiting with failure status due to previous errors\n",
    2,
  ],
  [
    'mkdir -p d/s; printf a > d/s/f; tar -cvf x.tar /data/d 2>&1; echo rc=$?',
    "tar: Removing leading `/' from member names\n/data/d/\n/data/d/s/\n/data/d/s/f\nrc=0\n",
    '',
    0,
  ],
  [
    'mkdir -p d/s; printf a > d/s/f; tar -cvf x.tar d/../d 2>&1; echo rc=$?',
    "tar: Removing leading `d/../' from member names\nd/../d/\nd/../d/s/\nd/../d/s/f\nrc=0\n",
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; printf b > g; tar -cvf - d missing g 2>&1 >/dev/null; echo rc=$?',
    'd/\nd/f\ntar: missing: Cannot stat: No such file or directory\ng\ntar: Exiting with failure status due to previous errors\nrc=2\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; printf b > g; tar -cvf x.tar -C d f missing -C .. g 2>&1; echo rc=$?',
    'f\ntar: missing: Cannot stat: No such file or directory\ng\ntar: Exiting with failure status due to previous errors\nrc=2\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; printf b > g; tar -cvf x.tar d /data/g 2>&1; echo rc=$?',
    "d/\nd/f\ntar: Removing leading `/' from member names\n/data/g\ntar: Removing leading `/' from hard link targets\nrc=0\n",
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; printf b > g; tar -cvf x.tar d x.tar g 2>&1; echo rc=$?',
    'd/\nd/f\ntar: x.tar: archive cannot contain itself; not dumped\ng\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; printf b > g; tar -cvf x.tar d g missing 2>&1; echo rc=$?',
    'd/\nd/f\ng\ntar: missing: Cannot stat: No such file or directory\ntar: Exiting with failure status due to previous errors\nrc=2\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; printf b > g; tar -cvf x.tar d m1 g m2 2>&1; echo rc=$?',
    'd/\nd/f\ntar: m1: Cannot stat: No such file or directory\ng\ntar: m2: Cannot stat: No such file or directory\ntar: Exiting with failure status due to previous errors\nrc=2\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; printf b > g; tar -cvf x.tar d missing g 2>&1; echo rc=$?',
    'd/\nd/f\ntar: missing: Cannot stat: No such file or directory\ng\ntar: Exiting with failure status due to previous errors\nrc=2\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; printf b > g; tar -cvf x.tar g ../data/d 2>&1; echo rc=$?',
    "g\ntar: Removing leading `../' from member names\n../data/d/\n../data/d/f\ntar: Removing leading `../' from hard link targets\nrc=0\n",
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; printf b > g; tar -cvf x.tar g /data/d missing 2>&1; echo rc=$?',
    "g\ntar: Removing leading `/' from member names\n/data/d/\n/data/d/f\ntar: Removing leading `/' from hard link targets\ntar: missing: Cannot stat: No such file or directory\ntar: Exiting with failure status due to previous errors\nrc=2\n",
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; printf b > g; tar -cvf x.tar g; sleep 1; touch g; tar -uvf x.tar g missing d 2>&1; echo rc=$?',
    'g\ng\ntar: missing: Cannot stat: No such file or directory\nd/\nd/f\ntar: Exiting with failure status due to previous errors\nrc=2\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; printf b > g; tar -cvf x.tar g; tar -rvf x.tar d missing 2>&1; echo rc=$?',
    'g\nd/\nd/f\ntar: missing: Cannot stat: No such file or directory\ntar: Exiting with failure status due to previous errors\nrc=2\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; printf b > g; tar -cvf x.tar missing d g 2>&1; echo rc=$?',
    'tar: missing: Cannot stat: No such file or directory\nd/\nd/f\ng\ntar: Exiting with failure status due to previous errors\nrc=2\n',
    '',
    0,
  ],
  [
    "mkdir d; printf a > d/f; printf b > g; tar -cvvf x.tar d missing g 2>&1 | sed 's/ .* / /'; echo rc=$?",
    'drwxr-xr-x d/\n-rw-r--r-- d/f\ntar: directory\n-rw-r--r-- g\ntar: errors\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; printf b > g; tar -czvf x.tgz d missing g 2>&1; echo rc=$?',
    'd/\nd/f\ntar: missing: Cannot stat: No such file or directory\ng\ntar: Exiting with failure status due to previous errors\nrc=2\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; tar -cf x.tar d; tar -rvf x.tar x.tar d 2>&1; echo rc=$?',
    'tar: x.tar: archive cannot contain itself; not dumped\nd/\nd/f\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; tar -cvzf x.tgz d x.tgz 2>&1; echo rc=$?',
    'd/\nd/f\nx.tgz\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; tar -cvf x.tar /data/d/ 2>&1; echo rc=$?',
    "tar: Removing leading `/' from member names\n/data/d/\n/data/d/f\nrc=0\n",
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; tar -cvf x.tar /data/d/../d/f 2>&1; echo rc=$?',
    "tar: Removing leading `/data/d/../' from member names\n/data/d/../d/f\nrc=0\n",
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; tar -cvf x.tar d x.tar 2>&1; echo rc=$?; tar -tf x.tar',
    'd/\nd/f\ntar: x.tar: archive cannot contain itself; not dumped\nrc=0\nd/\nd/f\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; tar -cvf x.tar d/../d/f 2>&1; echo rc=$?',
    "tar: Removing leading `d/../' from member names\nd/../d/f\nrc=0\n",
    '',
    0,
  ],
  [
    'mkdir e; printf b > g; tar -cvf x.tar /data/e /data/g 2>&1; echo rc=$?',
    "tar: Removing leading `/' from member names\n/data/e/\n/data/g\ntar: Removing leading `/' from hard link targets\nrc=0\n",
    '',
    0,
  ],
  [
    'mkdir e; tar -cvf x.tar /data/e 2>&1; echo rc=$?',
    "tar: Removing leading `/' from member names\n/data/e/\nrc=0\n",
    '',
    0,
  ],
  ['printf b > g; tar -cvPf x.tar /data/g 2>&1; echo rc=$?', '/data/g\nrc=0\n', '', 0],
  [
    'printf b > g; tar -cvf - /data/g 2>&1 >/dev/null; echo rc=$?',
    "tar: Removing leading `/' from member names\n/data/g\nrc=0\n",
    '',
    0,
  ],
  ['printf b > g; tar -cvf x.tar --transform s/g/h/ g 2>&1; echo rc=$?', 'g\nrc=0\n', '', 0],
  ['printf b > g; tar -cvf x.tar ./g 2>&1; echo rc=$?', './g\nrc=0\n', '', 0],
  [
    'printf b > g; tar -cvf x.tar ../data/g /data/g 2>&1; echo rc=$?',
    "tar: Removing leading `../' from member names\n../data/g\ntar: Removing leading `../' from hard link targets\ntar: Removing leading `/' from member names\n/data/g\nrc=0\n",
    '',
    0,
  ],
  [
    'printf b > g; tar -cvf x.tar //data/g 2>&1; echo rc=$?',
    "tar: Removing leading `//' from member names\n//data/g\nrc=0\n",
    '',
    0,
  ],
  [
    'printf b > g; tar -cvf x.tar /./data/g 2>&1; echo rc=$?',
    "tar: Removing leading `/' from member names\n/./data/g\nrc=0\n",
    '',
    0,
  ],
  [
    'printf b > g; tar -cvf x.tar /data/../data/g 2>&1; echo rc=$?',
    "tar: Removing leading `/data/../' from member names\n/data/../data/g\nrc=0\n",
    '',
    0,
  ],
  [
    'printf b > g; tar -cvf x.tar /data/g ../data/g 2>&1; echo rc=$?',
    "tar: Removing leading `/' from member names\n/data/g\ntar: Removing leading `/' from hard link targets\ntar: Removing leading `../' from member names\n../data/g\nrc=0\n",
    '',
    0,
  ],
  [
    'printf b > g; tar -cvf x.tar /data/g /data/g 2>&1; echo rc=$?',
    "tar: Removing leading `/' from member names\n/data/g\ntar: Removing leading `/' from hard link targets\n/data/g\nrc=0\n",
    '',
    0,
  ],
  [
    'printf b > g; tar -cvf x.tar /data/g; echo rc=$?',
    '/data/g\nrc=0\n',
    "tar: Removing leading `/' from member names\n",
    0,
  ],
  [
    'printf b > g; tar -cvf x.tar g /data/g; echo rc=$?',
    'g\n/data/g\nrc=0\n',
    "tar: Removing leading `/' from member names\n",
    0,
  ],
  [
    'printf b > g; tar -cf x.tar /data/g /data/g; echo rc=$?',
    'rc=0\n',
    "tar: Removing leading `/' from member names\ntar: Removing leading `/' from hard link targets\n",
    0,
  ],
  [
    'printf b > g; tar -cf x.tar /data/g 2>&1; echo rc=$?; tar -tf x.tar',
    "tar: Removing leading `/' from member names\nrc=0\ndata/g\n",
    '',
    0,
  ],
  [
    'printf b > g; ln -s /data/g l; tar -cvhf x.tar /data/l 2>&1; echo rc=$?',
    "tar: Removing leading `/' from member names\n/data/l\ntar: Removing leading `/' from hard link targets\nrc=0\n",
    '',
    0,
  ],
  [
    'printf b > g; ln -s g l; tar -cvf x.tar /data/l 2>&1; echo rc=$?',
    "tar: Removing leading `/' from member names\n/data/l\nrc=0\n",
    '',
    0,
  ],
  [
    'printf b > g; ln g h; tar -cvf x.tar /data/g /data/h 2>&1; echo rc=$?',
    "tar: Removing leading `/' from member names\n/data/g\ntar: Removing leading `/' from hard link targets\n/data/h\nrc=0\n",
    '',
    0,
  ],
  ['printf b > g; ln g h; tar -cvf x.tar g h 2>&1; echo rc=$?', 'g\nh\nrc=0\n', '', 0],
  [
    'printf b > g; mkdir d; printf a > d/f; tar -cf x.tar d /data/g; echo rc=$?',
    'rc=0\n',
    "tar: Removing leading `/' from member names\ntar: Removing leading `/' from hard link targets\n",
    0,
  ],
  [
    'printf b > g; mkdir e; tar -cvf x.tar /data/e /data/g; echo rc=$?',
    '/data/e/\n/data/g\nrc=0\n',
    "tar: Removing leading `/' from member names\ntar: Removing leading `/' from hard link targets\n",
    0,
  ],
  [
    'printf b > g; mkdir e; tar -cf x.tar /data/e /data/g; echo rc=$?',
    'rc=0\n',
    "tar: Removing leading `/' from member names\ntar: Removing leading `/' from hard link targets\n",
    0,
  ],
  [
    'printf b > g; printf c > h; tar -cf x.tar /data/g /data/h; echo rc=$?',
    'rc=0\n',
    "tar: Removing leading `/' from member names\ntar: Removing leading `/' from hard link targets\n",
    0,
  ],
  [
    'printf b > g; printf c > h; tar -cf x.tar h /data/g; echo rc=$?',
    'rc=0\n',
    "tar: Removing leading `/' from member names\ntar: Removing leading `/' from hard link targets\n",
    0,
  ],
  [
    'printf b > g; printf c > h; tar -cvf x.tar /data/g /data/h; echo rc=$?',
    '/data/g\n/data/h\nrc=0\n',
    "tar: Removing leading `/' from member names\ntar: Removing leading `/' from hard link targets\n",
    0,
  ],
  [
    'printf b > g; printf c > h; tar -cvf x.tar h /data/g; echo rc=$?',
    'h\n/data/g\nrc=0\n',
    "tar: Removing leading `/' from member names\ntar: Removing leading `/' from hard link targets\n",
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar --no-recursion -cf t.tar d; tar -tf t.tar; echo rc=$?',
    'd/\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/f; tar --no-recursion -cf t.tar d d/f; tar -tf t.tar; echo rc=$?',
    'd/\nd/f\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/f; tar -cf t.tar --no-recursion d --recursion d/e; tar -tf t.tar; echo rc=$?',
    'd/\nd/e/\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cf t.tar --no-recursion d --recursion d/e; tar -tf t.tar; echo rc=$?',
    'd/\nd/e/\nd/e/g\nrc=0\n',
    '',
    0,
  ],
  ['mkdir -p d/e; echo x > d/f; tar -cvf t.tar --no-recursion d; echo rc=$?', 'd/\nrc=0\n', '', 0],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cf t.tar d; tar --no-recursion -tf t.tar d; echo rc=$?',
    'd/\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cf t.tar d; tar -tf t.tar d; echo rc=$?',
    'd/\nd/e/\nd/e/g\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cf t.tar d; mkdir o; tar --no-recursion -xf t.tar -C o d; find o | sort; echo rc=$?',
    'o\no/d\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cf t.tar d; tar --no-recursion --delete -f t.tar d; tar -tf t.tar; echo rc=$?',
    'd/e/\nd/e/g\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cf t.tar d; tar --delete -f t.tar d; tar -tf t.tar; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar --no-rec -cf t.tar d; tar -tf t.tar; echo rc=$?',
    'd/\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -rf t.tar --no-recursion d; tar -tf t.tar; echo rc=$?',
    'd/\nrc=0\n',
    '',
    0,
  ],
  [
    "mkdir -p d/e; echo x > d/f; printf 'd\\n' > list; tar -cf t.tar --no-recursion -T list; tar -tf t.tar; echo rc=$?",
    'd/\nrc=0\n',
    '',
    0,
  ],
  [
    "mkdir -p d/e; echo x > d/f; printf 'd/e\\n' > list; tar -cf t.tar --no-recursion d --recursion -T list; tar -tf t.tar; echo rc=$?",
    'd/\nd/e/\nrc=0\n',
    '',
    0,
  ],
  [
    "mkdir -p d/e; echo x > d/f; printf 'd/e\\n' > list; tar -cf t.tar d/f --no-recursion -T list d; tar -tf t.tar; echo rc=$?",
    'd/f\nd/e/\nd/\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cf t.tar d; tar -tf t.tar --no-recursion d d/e; echo rc=$?',
    'd/\nd/e/\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cf t.tar d; tar -tf t.tar --no-recursion d --recursion d/e; echo rc=$?',
    'd/\nd/e/\nd/e/g\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cf t.tar d; tar -tf t.tar --no-recursion d/e/g; echo rc=$?',
    'd/e/g\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cf t.tar d; tar -tf t.tar --no-recursion e; echo rc=$?',
    'rc=2\n',
    'tar: e: Not found in archive\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cf t.tar d; tar -tf t.tar --no-recursion d/; echo rc=$?',
    'd/\nrc=0\n',
    '',
    0,
  ],
  [
    "mkdir -p d/e; echo x > d/e/g; tar -cf t.tar d; tar -tf t.tar --no-recursion --wildcards 'd*'; echo rc=$?",
    'd/\nd/e/\nd/e/g\nrc=0\n',
    '',
    0,
  ],
  [
    "mkdir -p d/e; echo x > d/e/g; tar -cf t.tar d; tar -tf t.tar --wildcards 'd*'; echo rc=$?",
    'd/\nd/e/\nd/e/g\nrc=0\n',
    '',
    0,
  ],
  [
    "mkdir -p d/e; echo x > d/e/g; tar -cf t.tar d; printf 'd\\n' > list; tar -tf t.tar --no-recursion -T list; echo rc=$?",
    'd/\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cvf t.tar --no-recursion d --recursion d; echo rc=$?',
    'd/\nd/\nd/e/\nd/e/g\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cf t.tar --recursion d; tar -tf t.tar; echo rc=$?',
    'd/\nd/e/\nd/e/g\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cf t.tar --no-recursion --no-recursion d; tar -tf t.tar; echo rc=$?',
    'd/\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar --no-recursion -cf t.tar d/e/g d; tar -tf t.tar; echo rc=$?',
    'd/e/g\nd/\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; ln -s d l; tar --no-recursion -chf t.tar l; tar -tf t.tar; echo rc=$?',
    'l/\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar cf t.tar --no-recursion d; tar tf t.tar; echo rc=$?',
    'd/\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cf t.tar d; mkdir o; tar -xf t.tar -C o --no-recursion d/e; find o | sort; echo rc=$?',
    'o\no/d\no/d/e\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -cf t.tar d --recursion; echo rc=$?; tar -tf t.tar',
    'rc=2\nd/\nd/f\n',
    'tar: The following options were used after non-option arguments.  These options are positional and affect only arguments that follow them.  Please, rearrange them properly.\ntar: --recursion has no effect\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -cf t.tar d --exclude=x; echo rc=$?; tar -tf t.tar',
    'rc=2\nd/\nd/f\n',
    "tar: The following options were used after non-option arguments.  These options are positional and affect only arguments that follow them.  Please, rearrange them properly.\ntar: --exclude 'x' has no effect\ntar: Exiting with failure status due to previous errors\n",
    0,
  ],
  [
    'mkdir d e; echo x > d/f; tar -cf t.tar d -C e; echo rc=$?; tar -tf t.tar',
    'rc=2\nd/\nd/f\n',
    "tar: The following options were used after non-option arguments.  These options are positional and affect only arguments that follow them.  Please, rearrange them properly.\ntar: -C 'e' has no effect\ntar: Exiting with failure status due to previous errors\n",
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -cf t.tar --no-recursion d --recursion; echo rc=$?; tar -tf t.tar',
    'rc=2\nd/\n',
    'tar: The following options were used after non-option arguments.  These options are positional and affect only arguments that follow them.  Please, rearrange them properly.\ntar: --recursion has no effect\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -cf t.tar d; mkdir o; tar -xf t.tar -C o d --no-recursion; echo rc=$?; find o | sort',
    'rc=0\no\no/d\no/d/f\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -cf t.tar --no-recursion; echo rc=$?',
    'rc=2\n',
    "tar: Cowardly refusing to create an empty archive\nTry 'tar --help' or 'tar --usage' for more information.\n",
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -cf t.tar d; tar -tf t.tar --no-recursion; echo rc=$?',
    'd/\nd/f\nrc=0\n',
    '',
    0,
  ],
  [
    "mkdir d; echo x > d/f; printf 'd\\n' > list; tar -cf t.tar -T list --recursion; echo rc=$?; tar -tf t.tar",
    'rc=2\nd/\nd/f\n',
    'tar: The following options were used after non-option arguments.  These options are positional and affect only arguments that follow them.  Please, rearrange them properly.\ntar: --recursion has no effect\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -cf t.tar d --exclude=x --no-recursion; echo rc=$?',
    'rc=2\n',
    "tar: The following options were used after non-option arguments.  These options are positional and affect only arguments that follow them.  Please, rearrange them properly.\ntar: --exclude 'x' has no effect\ntar: --no-recursion has no effect\ntar: Exiting with failure status due to previous errors\n",
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -cf t.tar d --no-rec; echo rc=$?',
    'rc=2\n',
    'tar: The following options were used after non-option arguments.  These options are positional and affect only arguments that follow them.  Please, rearrange them properly.\ntar: --no-recursion has no effect\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar --no-recursion -cf t.tar d; tar -tf t.tar; echo rc=$?',
    'd/\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/f; tar --no-recursion -cf t.tar d d/f; tar -tf t.tar; echo rc=$?',
    'd/\nd/f\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/f; tar -cf t.tar --no-recursion d --recursion d/e; tar -tf t.tar; echo rc=$?',
    'd/\nd/e/\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cf t.tar --no-recursion d --recursion d/e; tar -tf t.tar; echo rc=$?',
    'd/\nd/e/\nd/e/g\nrc=0\n',
    '',
    0,
  ],
  ['mkdir -p d/e; echo x > d/f; tar -cvf t.tar --no-recursion d; echo rc=$?', 'd/\nrc=0\n', '', 0],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cf t.tar d; tar --no-recursion -tf t.tar d; echo rc=$?',
    'd/\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cf t.tar d; tar -tf t.tar d; echo rc=$?',
    'd/\nd/e/\nd/e/g\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cf t.tar d; mkdir o; tar --no-recursion -xf t.tar -C o d; find o | sort; echo rc=$?',
    'o\no/d\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cf t.tar d; tar --no-recursion --delete -f t.tar d; tar -tf t.tar; echo rc=$?',
    'd/e/\nd/e/g\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/g; tar -cf t.tar d; tar --delete -f t.tar d; tar -tf t.tar; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar --no-rec -cf t.tar d; tar -tf t.tar; echo rc=$?',
    'd/\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -rf t.tar --no-recursion d; tar -tf t.tar; echo rc=$?',
    'd/\nrc=0\n',
    '',
    0,
  ],
  ['echo x > f; tar -cf t.tar f; tar -df t.tar; echo rc=$?', 'rc=0\n', '', 0],
  [
    'echo x > f; tar -cf t.tar f; rm f; tar -df t.tar; echo rc=$?',
    'rc=1\n',
    'tar: f: Warning: Cannot stat: No such file or directory\n',
    0,
  ],
  [
    "echo x > f; tar -cf t.tar f; touch -d '2001-01-01' f; tar -df t.tar; echo rc=$?",
    'f: Mod time differs\nrc=1\n',
    '',
    0,
  ],
  [
    'echo x > f; tar -cf t.tar f; chmod 600 f; tar -df t.tar; echo rc=$?',
    'f: Mode differs\nrc=1\n',
    '',
    0,
  ],
  [
    'echo x > f; tar -cf t.tar f; rm f; mkdir f; tar -df t.tar; echo rc=$?',
    'f: File type differs\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -cf t.tar d; echo y > d/g; tar -df t.tar; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -cf t.tar d; rm d/f; tar -df t.tar; echo rc=$?',
    'rc=1\n',
    'tar: d/f: Warning: Cannot stat: No such file or directory\n',
    0,
  ],
  [
    'echo x > f; echo y > g; tar -cf t.tar f g; echo zz > g; tar -df t.tar f; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    'echo x > f; tar -cf t.tar f; tar -df t.tar missing; echo rc=$?',
    'rc=2\n',
    'tar: missing: Not found in archive\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  ['echo x > f; tar -cf t.tar f; tar --diff -f t.tar; echo rc=$?', 'rc=0\n', '', 0],
  ['echo x > f; tar -cf t.tar f; tar --compare -f t.tar; echo rc=$?', 'rc=0\n', '', 0],
  [
    'echo x > f; ln -s f l; tar -cf t.tar l; rm l; ln -s g l; tar -df t.tar; echo rc=$?',
    'l: Symlink differs\nrc=1\n',
    '',
    0,
  ],
  [
    'echo x > f; ln -s f l; tar -cf t.tar l; rm l; echo x > l; tar -df t.tar; echo rc=$?',
    'rc=2\n',
    'tar: l: Cannot readlink: Invalid argument\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    'echo x > f; tar -cf t.tar f; tar -dcf t.tar f; echo rc=$?',
    'rc=2\n',
    "tar: You may not specify more than one '-Acdtrux', '--delete' or  '--test-label' option\nTry 'tar --help' or 'tar --usage' for more information.\n",
    0,
  ],
  [
    'echo x > f; echo y > g; tar -cf a.tar f; tar -cf b.tar g; tar -Af a.tar b.tar; tar -tf a.tar; echo rc=$?',
    'f\ng\nrc=0\n',
    '',
    0,
  ],
  [
    'echo x > f; echo y > g; echo z > h; tar -cf a.tar f; tar -cf b.tar g; tar -cf c.tar h; tar -Af a.tar b.tar c.tar; tar -tf a.tar; echo rc=$?',
    'f\ng\nrc=0\n',
    '',
    0,
  ],
  ['echo x > f; tar -cf a.tar f; tar -Af a.tar; tar -tf a.tar; echo rc=$?', 'f\nrc=0\n', '', 0],
  [
    'echo x > f; tar -cf a.tar f; tar -Af a.tar missing.tar; echo rc=$?; tar -tf a.tar',
    'rc=2\nf\n',
    'tar: missing.tar: Cannot open: No such file or directory\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  ['echo x > f; tar -cf a.tar f; tar -Af a.tar f; echo rc=$?; tar -tf a.tar', 'rc=0\nf\n', '', 0],
  [
    'echo x > f; echo y > g; tar -cf b.tar g; tar -Af a.tar b.tar; echo rc=$?; tar -tf a.tar',
    'rc=0\ng\n',
    '',
    0,
  ],
  [
    'echo x > f; echo y > g; tar -cf a.tar f; tar -cf b.tar g; tar --catenate -f a.tar b.tar; tar -tf a.tar; echo rc=$?',
    'f\ng\nrc=0\n',
    '',
    0,
  ],
  [
    'echo x > f; echo y > g; tar -cf a.tar f; tar -cf b.tar g; tar --concatenate -f a.tar b.tar; tar -tf a.tar; echo rc=$?',
    'f\ng\nrc=0\n',
    '',
    0,
  ],
  [
    'echo x > f; echo y > g; tar -cf a.tar f; tar -cf b.tar g; tar -Avf a.tar b.tar; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    'echo x > f; echo y > g; tar -cf a.tar f; tar -czf b.tgz g; tar -Af a.tar b.tgz; echo rc=$?; tar -tf a.tar',
    'rc=0\nf\n',
    '',
    0,
  ],
  [
    'echo x > f; echo y > g; tar -czf a.tgz f; tar -cf b.tar g; tar -Azf a.tgz b.tar; echo rc=$?',
    'rc=2\n',
    "tar: Cannot concatenate compressed archives\nTry 'tar --help' or 'tar --usage' for more information.\n",
    0,
  ],
  [
    'echo x > f; echo y > g; tar -cf a.tar f; tar -cf b.tar g; tar -A b.tar > /dev/null; echo rc=$?',
    'rc=2\n',
    "tar: Options '-Aru' are incompatible with '-f -'\nTry 'tar --help' or 'tar --usage' for more information.\n",
    0,
  ],
  [
    'echo x > f; tar -cf a.tar f; tar -Af a.tar a.tar; echo rc=$?; tar -tf a.tar',
    'rc=0\nf\nf\n',
    '',
    0,
  ],
  [
    'echo x > f; echo y > g; tar -cf a.tar f; tar -cf b.tar g; tar -Af a.tar b.tar; wc -c < a.tar; echo rc=$?',
    '20480\nrc=0\n',
    '',
    0,
  ],
  [
    'echo x > f; tar -cf a.tar f; tar -Acf a.tar a.tar; echo rc=$?',
    'rc=2\n',
    "tar: You may not specify more than one '-Acdtrux', '--delete' or  '--test-label' option\nTry 'tar --help' or 'tar --usage' for more information.\n",
    0,
  ],
  [
    'echo x > f; touch -d 2001-01-01 f; tar -cf t.tar f; echo yy > f; chmod 600 f; touch -d 2002-02-02 f; tar -df t.tar; echo rc=$?',
    'f: Mode differs\nf: Mod time differs\nf: Size differs\nrc=1\n',
    '',
    0,
  ],
  [
    'echo x > f; touch -d 2001-01-01 f; tar -cf t.tar f; echo yy > f; touch -d 2001-01-01 f; tar -df t.tar; echo rc=$?',
    'f: Size differs\nrc=1\n',
    '',
    0,
  ],
  [
    'echo x > f; touch -d 2001-01-01 f; tar -cf t.tar f; echo y > f; touch -d 2001-01-01 f; tar -df t.tar; echo rc=$?',
    'f: Contents differ\nrc=1\n',
    '',
    0,
  ],
  [
    'echo x > f; touch -d 2001-01-01 f; tar -cf t.tar f; echo y > f; chmod 600 f; touch -d 2001-01-01 f; tar -df t.tar; echo rc=$?',
    'f: Mode differs\nf: Contents differ\nrc=1\n',
    '',
    0,
  ],
  [
    'echo x > f; touch -d 2001-01-01 f; tar -cf t.tar f; touch -d 2001-01-01 f; tar -df t.tar; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    "echo x > f; touch -d '2001-01-01 00:00:00' f; tar -cf t.tar f; touch -d '2001-01-01 00:00:00.5' f; tar -df t.tar; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    'mkdir d; touch -d 2001-01-01 d; tar -cf t.tar d; chmod 700 d; touch -d 2001-01-01 d; tar -df t.tar; echo rc=$?',
    'd: Mode differs\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir d; touch -d 2001-01-01 d; tar -cf t.tar d; touch -d 2002-01-01 d; tar -df t.tar; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    'mkdir d; tar -cf t.tar d; rmdir d; echo x > d; tar -df t.tar; echo rc=$?',
    'd: File type differs\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir d; tar -cf t.tar d; rmdir d; tar -df t.tar; echo rc=$?',
    'rc=1\n',
    'tar: d: Warning: Cannot stat: No such file or directory\n',
    0,
  ],
  [
    'echo x > f; ln -s f l; tar -cf t.tar l; rm l; tar -df t.tar; echo rc=$?',
    'rc=1\n',
    'tar: l: Warning: Cannot readlink: No such file or directory\n',
    0,
  ],
  [
    'echo x > f; touch -d 2001-01-01 f; tar -cf t.tar f; rm f; echo x > g; ln -s g f; tar -df t.tar; echo rc=$?',
    'f: File type differs\nrc=1\n',
    '',
    0,
  ],
  ['mkdir d; echo x > d/f; tar -cf t.tar d; tar -dvf t.tar; echo rc=$?', 'd/\nd/f\nrc=0\n', '', 0],
  [
    'echo x > f; echo y > g; touch -d 2001-01-01 f g; tar -cf t.tar f g; rm f; echo zz > g; touch -d 2001-01-01 g; tar -df t.tar; echo rc=$?',
    'g: Size differs\nrc=1\n',
    'tar: f: Warning: Cannot stat: No such file or directory\n',
    0,
  ],
  [
    'echo x > f; ln -s f l; touch -d 2001-01-01 f; tar -cf t.tar l f; rm l; echo x > l; echo yy > f; touch -d 2001-01-01 f; tar -df t.tar; echo rc=$?',
    'f: Size differs\nrc=2\n',
    'tar: l: Cannot readlink: Invalid argument\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  ['echo x > f; ln -s f l; tar -cf t.tar l; tar -df t.tar; echo rc=$?', 'rc=0\n', '', 0],
  [
    ': > f; touch -d 2001-01-01 f; tar -cf t.tar f; touch -d 2001-01-01 f; tar -df t.tar; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  ['tar -cf t.tar -T /dev/null; tar -df t.tar; echo rc=$?', 'rc=0\n', '', 0],
  [
    'echo x > f; touch -d 2001-01-01 f; tar -cf t.tar f; mkdir o; echo yy > o/f; touch -d 2001-01-01 o/f; tar -C o -df t.tar; echo rc=$?',
    'f: Size differs\nrc=1\n',
    '',
    0,
  ],
  [
    'echo x > f; touch -d 2001-01-01 f; tar -cf t.tar f; echo yy > f; touch -d 2001-01-01 f; tar --compare --file=t.tar f; echo rc=$?',
    'f: Size differs\nrc=1\n',
    '',
    0,
  ],
  [
    'echo x > f; touch -d 2001-01-01 f; tar -cf t.tar f; echo yy > f; touch -d 2001-01-01 f; tar -dvf t.tar; echo rc=$?',
    'f\nf: Size differs\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/f; touch -d 2001-01-01 d/e/f; tar -cf t.tar d; echo yy > d/e/f; touch -d 2001-01-01 d/e/f; tar -df t.tar d/e; echo rc=$?',
    'd/e/f: Size differs\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/f; touch -d 2001-01-01 d/e/f; tar -cf t.tar d; echo yy > d/e/f; touch -d 2001-01-01 d/e/f; tar -df t.tar --strip-components=1; echo rc=$?',
    'rc=1\n',
    'tar: : Warning: Cannot stat: No such file or directory\ntar: e: Warning: Cannot stat: No such file or directory\ntar: e/f: Warning: Cannot stat: No such file or directory\n',
    0,
  ],
  [
    'echo x > f; touch -d 2001-01-01 f; tar -cf t.tar f; echo yy > f; touch -d 2001-01-01 f; tar -d -O -f t.tar; echo rc=$?',
    'rc=1\n',
    'f: Size differs\n',
    0,
  ],
  [
    'echo x > f; tar -cf t.tar f; tar -df t.tar -x; echo rc=$?',
    'rc=2\n',
    "tar: You may not specify more than one '-Acdtrux', '--delete' or  '--test-label' option\nTry 'tar --help' or 'tar --usage' for more information.\n",
    0,
  ],
  [
    'echo x > f; tar -cf t.tar f; tar -d; echo rc=$?',
    'rc=2\n',
    'tar: This does not look like a tar archive\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    'echo x > f; tar -cf a.tar f; tar -Af a.tar a.tar; wc -c < a.tar; echo rc=$?',
    '20480\nrc=0\n',
    '',
    0,
  ],
  [
    'echo x > f; echo y > g; tar -cf b.tar g; tar -Af a.tar b.tar; wc -c < a.tar; echo rc=$?',
    '20480\nrc=0\n',
    '',
    0,
  ],
  [
    'echo x > f; echo y > g; tar -cf a.tar f; tar -cf b.tar g; tar -Af a.tar b.tar missing.tar; echo rc=$?; tar -tf a.tar',
    'rc=2\nf\ng\n',
    'tar: missing.tar: Cannot open: No such file or directory\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    'echo x > f; echo y > g; tar -cf a.tar f; tar -cf b.tar g; tar -Af a.tar missing.tar b.tar; echo rc=$?; tar -tf a.tar',
    'rc=2\nf\ng\n',
    'tar: missing.tar: Cannot open: No such file or directory\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    "echo x > f; tar -cf a.tar f; head -c 600 /dev/zero | tr '\\0' 'x' > junk; tar -Af a.tar junk; echo rc=$?; tar -tf a.tar; echo rc=$?; wc -c < a.tar",
    'rc=0\nf\nrc=2\n10240\n',
    'tar: Skipping to next header\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    'echo x > f; tar -cf a.tar f; mkdir d; tar -Af a.tar d; echo rc=$?; tar -tf a.tar',
    'rc=2\nf\n',
    'tar: d: Cannot read: Is a directory\ntar: Error is not recoverable: exiting now\n',
    0,
  ],
  [
    'echo x > f; echo y > g; tar -cf a.tar f; tar -cf b.tar g; tar -Af a.tar b.tar; tar -tvf a.tar | wc -l; echo rc=$?',
    '2\nrc=0\n',
    '',
    0,
  ],
  [
    'echo x > f; echo y > g; tar -cf a.tar f; tar -cf b.tar g; tar -A -f a.tar -- b.tar; tar -tf a.tar; echo rc=$?',
    'f\ng\nrc=0\n',
    '',
    0,
  ],
  [
    'echo x > f; echo y > g; tar -cf a.tar f; mkdir s; tar -cf s/b.tar g; tar -Af a.tar -C s b.tar; echo rc=$?; tar -tf a.tar',
    'rc=0\nf\ng\n',
    '',
    0,
  ],
  [
    'echo x > f; echo y > g; tar -cf a.tar f; tar -cf b.tar g; tar -Af a.tar b.tar g; echo rc=$?; tar -tf a.tar',
    'rc=0\nf\ng\n',
    '',
    0,
  ],
  ["echo x > f; tar -cf a.tar f; tar -Af a.tar ''; echo rc=$?", 'rc=0\n', '', 0],
  [
    'echo x > f; tar -cf a.tar f; head -c 100 /dev/zero > z; tar -Af a.tar z; echo rc=$?; wc -c < a.tar',
    'rc=0\n10240\n',
    '',
    0,
  ],
  [
    'printf junkjunk > a.tar; echo y > g; tar -cf b.tar g; tar -Af a.tar b.tar; echo rc=$?; wc -c < a.tar',
    'rc=0\n20488\n',
    '',
    0,
  ],
  [
    'echo x > f; touch -d 2001-01-01 f; tar -czf t.tgz f; echo yy > f; touch -d 2001-01-01 f; tar -dzf t.tgz; echo rc=$?',
    'f: Size differs\nrc=1\n',
    '',
    0,
  ],
  [
    'echo x > f; touch -d 2001-01-01 f; tar -cf t.tar f; echo yy > f; touch -d 2001-01-01 f; tar -d < t.tar; echo rc=$?',
    'f: Size differs\nrc=1\n',
    '',
    0,
  ],
  [
    'echo x > f; touch -d 2001-01-01 f; tar -cjf t.tbz f; echo y > f; touch -d 2001-01-01 f; tar -df t.tbz; echo rc=$?',
    'f: Contents differ\nrc=1\n',
    '',
    0,
  ],
  [
    'echo x > f; echo y > g; touch -d 2001-01-01 f g; tar -cf t.tar f g; echo zz > g; touch -d 2001-01-01 g; tar -df t.tar g; echo rc=$?',
    'g: Size differs\nrc=1\n',
    '',
    0,
  ],
  [
    'echo x > f; echo y > g; touch -d 2001-01-01 f g; tar -cf t.tar f g; echo zz > g; touch -d 2001-01-01 g; tar -df t.tar f; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    'echo x > f; touch -d 2001-01-01 f; tar -cf t.tar f; mkdir o; echo y > o/f; touch -d 2001-01-01 o/f; tar -df t.tar -C o; echo rc=$?',
    'f: Contents differ\nrc=1\n',
    '',
    0,
  ],
  [
    'echo x > f; touch -d 2001-01-01 f; tar -cf t.tar f; echo yy > f; touch -d 2001-01-01 f; tar -df t.tar --exclude f; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    "echo x > f; touch -d 2001-01-01 f; tar -cf t.tar f; echo yy > f; touch -d 2001-01-01 f; tar -df t.tar --wildcards 'f*'; echo rc=$?",
    'f: Size differs\nrc=1\n',
    '',
    0,
  ],
  [
    "head -c 3000 /dev/zero | tr '\\0' 'a' > f; touch -d 2001-01-01 f; tar -cf t.tar f; head -c 3000 /dev/zero | tr '\\0' 'a' > f; printf b >> f; truncate -s 3000 f; touch -d 2001-01-01 f; tar -df t.tar; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    "head -c 3000 /dev/zero | tr '\\0' 'a' > f; touch -d 2001-01-01 f; tar -cf t.tar f; head -c 2999 /dev/zero | tr '\\0' 'a' > f; printf b >> f; touch -d 2001-01-01 f; tar -df t.tar; echo rc=$?",
    'f: Contents differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; echo x > d/e/f; touch -d 2001-01-01 d/e/f; tar -cf t.tar d; rm -r d; tar -df t.tar; echo rc=$?',
    'rc=1\n',
    'tar: d: Warning: Cannot stat: No such file or directory\ntar: d/e: Warning: Cannot stat: No such file or directory\ntar: d/e/f: Warning: Cannot stat: No such file or directory\n',
    0,
  ],
  [
    'echo x > f; tar -cf t.tar f; tar -df t.tar g h; echo rc=$?',
    'rc=2\n',
    'tar: g: Not found in archive\ntar: h: Not found in archive\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    'echo x > f; tar -cf a.tar f; tar -Af a.tar a.tar; tar -tf a.tar; echo rc=$?',
    'f\nf\nrc=0\n',
    '',
    0,
  ],
  [
    'echo x > f; echo y > g; tar -cf a.tar f; tar -cf b.tar g; tar -Af a.tar b.tar; tar -xOf a.tar g; echo rc=$?',
    'y\nrc=0\n',
    '',
    0,
  ],
  [
    'echo x > f; echo y > g; tar -cf a.tar f; tar -cf b.tar g; tar -rf a.tar g; tar -Af a.tar b.tar; tar -tf a.tar; echo rc=$?',
    'f\ng\ng\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir d1 d2 e; touch d1/x d2/y e/z; tar -c --no-recursion -f a.tar d* --recursion e; echo rc=$?; tar -tf a.tar',
    'rc=0\nd1/\nd2/\ne/\ne/z\n',
    '',
    0,
  ],
  [
    'mkdir d1 d2 e; touch d1/x d2/y e/z; tar -c -f a.tar d* --no-recursion e; echo rc=$?; tar -tf a.tar',
    'rc=0\nd1/\nd1/x\nd2/\nd2/y\ne/\n',
    '',
    0,
  ],
  [
    "mkdir d1 d2 e; touch d1/x d2/y e/z; tar -c --no-recursion -f a.tar 'd*' --recursion e; echo rc=$?; tar -tf a.tar",
    'rc=2\ne/\ne/z\n',
    'tar: d*: Cannot stat: No such file or directory\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    "mkdir d1 d2 e; touch d1/x d2/y e/z; printf 'd1\\nd2\\n' > list; tar -c --no-recursion -f a.tar -T list --recursion e; echo rc=$?; tar -tf a.tar",
    'rc=0\nd1/\nd2/\ne/\ne/z\n',
    '',
    0,
  ],
  [
    'echo x > f; echo y > g; tar -cf a.tar f; tar -cf b.tar g; echo b.tar > list; tar -Af a.tar -T list; echo rc=$?; tar -tf a.tar',
    'rc=0\nf\ng\n',
    '',
    0,
  ],
  [
    'echo x > f; echo y > g; echo z > h; tar -cf a.tar f; tar -cf b.tar g; tar -cf c.tar h; echo b.tar > list; tar -Af a.tar -T list c.tar; echo rc=$?; tar -tf a.tar',
    'rc=0\nf\ng\n',
    '',
    0,
  ],
  [
    'echo x > f; echo y > g; echo z > h; tar -cf a.tar f; tar -cf b.tar g; tar -cf c.tar h; echo b.tar > list; tar -Af a.tar c.tar -T list; echo rc=$?; tar -tf a.tar',
    'rc=0\nf\nh\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -C d -cf a.tar .; tar -C d -df a.tar; echo rc=$?; tar -tf a.tar',
    'rc=0\n./\n./f\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -C d -cf a.tar .; chmod 700 d; tar -C d -df a.tar; echo rc=$?',
    '.: Mode differs\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir d e; echo x > d/f; tar -C d -cf a.tar .; tar -C e -df a.tar; echo rc=$?',
    'rc=1\n',
    'tar: ./f: Warning: Cannot stat: No such file or directory\n',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -C d -cf a.tar ./; tar -tf a.tar; tar -C d -df a.tar; echo rc=$?',
    './\n./f\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -cf a.tar d; cd d; tar --strip-components=1 -df ../a.tar; echo rc=$?',
    'rc=1\n',
    'tar: : Warning: Cannot stat: No such file or directory\n',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -cf a.tar d; tar --strip-components=2 -df a.tar; echo rc=$?',
    'rc=1\n',
    'tar: : Warning: Cannot stat: No such file or directory\ntar: : Warning: Cannot stat: No such file or directory\n',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -C d -cf a.tar .; rm d/f; tar -C d -df a.tar; echo rc=$?',
    'rc=1\n',
    'tar: ./f: Warning: Cannot stat: No such file or directory\n',
    0,
  ],
  [
    'mkdir d; echo x > d/f; ln -s f d/l; tar -C d -cf a.tar .; rm d/l; ln -s g d/l; tar -C d -df a.tar; echo rc=$?',
    './l: Symlink differs\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -C d -cf a.tar .; rm -r d; echo z > d; tar -C . -df a.tar; echo rc=$?',
    'rc=1\n',
    'tar: ./f: Warning: Cannot stat: No such file or directory\n',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -C d -cf a.tar .; tar -C d -df a.tar ./f; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; tar -C d -cf a.tar .; tar -C d -df a.tar f; echo rc=$?',
    'rc=2\n',
    'tar: f: Not found in archive\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    'mkdir d1 d2; touch d1/x d2/y z w; echo z > list; tar -cf a.tar d* -T list w; echo rc=$?; tar -tf a.tar',
    'rc=0\nd1/\nd1/x\nd2/\nd2/y\nz\nw\n',
    '',
    0,
  ],
  [
    'mkdir d1 d2; touch d1/x d2/y z w; echo z > list; tar -cf a.tar w -T list d*; echo rc=$?; tar -tf a.tar',
    'rc=0\nw\nz\nd1/\nd1/x\nd2/\nd2/y\n',
    '',
    0,
  ],
  [
    'mkdir d1 d2; touch d1/x d2/y z; echo z > list; tar -c --no-recursion -f a.tar d* -T list --recursion d*; echo rc=$?; tar -tf a.tar',
    'rc=0\nd1/\nd2/\nz\nd1/\nd1/x\nd2/\nd2/y\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; touch -d 2001-01-01 d/f; tar -C d -cf a.tar .; echo y > d/f; touch -d 2001-01-01 d/f; tar -C d -df a.tar; echo rc=$?',
    './f: Contents differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; touch -d 2001-01-01 d/f; tar -cf a.tar d; echo y > d/f; touch -d 2001-01-01 d/f; chmod 700 d; tar -df a.tar; echo rc=$?',
    'd: Mode differs\nd/f: Contents differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; touch -d 2001-01-01 d/f; tar -cf a.tar d; echo y > d/f; touch -d 2001-01-01 d/f; cd d; tar --strip-components=1 -df ../a.tar; echo rc=$?',
    'f: Contents differ\nrc=1\n',
    'tar: : Warning: Cannot stat: No such file or directory\n',
    0,
  ],
  [
    'mkdir d; echo x > d/f; touch -d 2001-01-01 d/f; tar -cf a.tar ./d; echo y > d/f; touch -d 2001-01-01 d/f; tar -df a.tar; echo rc=$?',
    './d/f: Contents differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; touch -d 2001-01-01 d/f; tar -cf a.tar ./d; echo y > d/f; touch -d 2001-01-01 d/f; tar --strip-components=1 -df a.tar; echo rc=$?',
    'd/f: Contents differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; touch -d 2001-01-01 d/f; tar -cf a.tar ./d; echo y > d/f; touch -d 2001-01-01 d/f; cd d; tar --strip-components=2 -df ../a.tar; echo rc=$?',
    'f: Contents differ\nrc=1\n',
    'tar: : Warning: Cannot stat: No such file or directory\n',
    0,
  ],
  [
    'mkdir -p d/s; echo x > d/s/f; touch -d 2001-01-01 d/s/f; tar -C d -cf a.tar .; echo y > d/s/f; touch -d 2001-01-01 d/s/f; tar -C d -dvf a.tar; echo rc=$?',
    './\n./s/\n./s/f\n./s/f: Contents differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir -p d/s; echo x > d/s/f; touch -d 2001-01-01 d/s/f; tar -C d -cf a.tar ./s/; echo y > d/s/f; touch -d 2001-01-01 d/s/f; tar -C d -df a.tar; echo rc=$?',
    './s/f: Contents differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; touch -d 2001-01-01 d/f; tar -C d -cf a.tar .; echo y > d/f; touch -d 2001-01-01 d/f; tar -C d -dOf a.tar; echo rc=$?',
    'rc=1\n',
    './f: Contents differ\n',
    0,
  ],
  [
    'mkdir d; echo x > d/f; touch -d 2001-01-01 d/f; tar -cf a.tar d/./f; echo y > d/f; touch -d 2001-01-01 d/f; tar -df a.tar; echo rc=$?',
    'd/./f: Contents differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; touch -d 2001-01-01 d/f; tar -cf a.tar d//f; echo y > d/f; touch -d 2001-01-01 d/f; tar -df a.tar; echo rc=$?',
    'd//f: Contents differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir d; touch -d 2001-01-01 d; tar -cf t.tar d; touch -d 2002-02-02 d; tar -df t.tar; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    'mkdir d; echo x > d/f; touch -d 2001-01-01 d/f d; tar -C d -cf a.tar .; touch -d 2002-02-02 d; tar -C d -df a.tar; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    'echo x > f; ln -s f l; touch -h -d 2001-01-01 l; tar -cf t.tar l; touch -h -d 2002-02-02 l; tar -df t.tar; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    "echo x > f; echo y > g; tar -cf a.tar f; tar -cf b.tar g; printf -- '--bogus\\nb.tar\\n' > list; tar -Af a.tar -T list; echo rc=$?; tar -tf a.tar",
    'rc=2\nf\ng\n',
    'tar: list:1: unrecognized option\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    "echo x > f; echo y > g; tar -cf a.tar f; tar -cf b.tar g; printf -- 'b.tar\\n--bogus\\n' > list; tar -Af a.tar -T list; echo rc=$?; tar -tf a.tar",
    'rc=2\nf\ng\n',
    'tar: list:2: unrecognized option\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    "echo x > f; echo y > g; tar -cf a.tar f; tar -cf b.tar g; printf -- '--bogus\\n' > list; tar -Af a.tar -T list b.tar; echo rc=$?; tar -tf a.tar",
    'rc=2\nf\ng\n',
    'tar: list:1: unrecognized option\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    "echo x > f; echo y > g; tar -cf a.tar f; tar -cf b.tar g; printf -- '--bogus\\nnone.tar\\n' > list; tar -Af a.tar -T list b.tar; echo rc=$?; tar -tf a.tar",
    'rc=2\nf\ng\n',
    'tar: list:1: unrecognized option\ntar: none.tar: Cannot open: No such file or directory\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    "echo x > f; printf -- '--bogus\\nf\\n' > list; tar -cf a.tar -T list; echo rc=$?; tar -tf a.tar",
    'rc=2\nf\n',
    'tar: list:1: unrecognized option\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    "echo x > f; tar -cf a.tar f; printf -- '--bogus\\nf\\n' > list; tar -tf a.tar -T list; echo rc=$?",
    'f\nrc=2\n',
    'tar: list:1: unrecognized option\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    "echo x > f; tar -cf a.tar f; printf -- '--bogus\\nf\\n' > list; tar -xOf a.tar -T list; echo rc=$?",
    'x\nrc=2\n',
    'tar: list:1: unrecognized option\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    "echo x > f; echo y > g; tar -cf a.tar f g; printf -- '--bogus\\nf\\n' > list; tar --delete -f a.tar -T list; echo rc=$?; tar -tf a.tar",
    'rc=2\ng\n',
    'tar: list:1: unrecognized option\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    "echo x > f; tar -cf a.tar f; printf -- '--bogus\\nf\\n' > list; tar -df a.tar -T list; echo rc=$?",
    'rc=2\n',
    'tar: list:1: unrecognized option\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    "echo x > f; echo y > g; tar -cf a.tar f; printf -- '--bogus\\ng\\n' > list; tar -rf a.tar -T list; echo rc=$?; tar -tf a.tar",
    'rc=2\nf\ng\n',
    'tar: list:1: unrecognized option\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    "mkdir -p d/x e/y; printf -- '--no-recursion\\n' > L; printf 'd\\n' > M; tar -cf a.tar -T L -T M; echo rc=$?; tar -tf a.tar",
    'rc=0\nd/\n',
    '',
    0,
  ],
  [
    "mkdir -p d/x e/y; printf -- '--no-recursion\\n' > L; tar -cf a.tar -T L --recursion e; echo rc=$?; tar -tf a.tar",
    'rc=0\ne/\ne/y/\n',
    '',
    0,
  ],
  [
    "mkdir -p d/x e/y; tar -cf a.tar d e; printf -- '--no-recursion\\nd\\n' > L; tar -tf a.tar -T L e; echo rc=$?",
    'd/\ne/\nrc=0\n',
    '',
    0,
  ],
  [
    "mkdir -p d/x e/y; printf -- '--no-recursion\\0d\\0' > L; tar --null -cf a.tar -T L; echo rc=$?; tar -tf a.tar",
    'rc=2\nd/\nd/x/\n',
    'tar: --no-recursion: Cannot stat: No such file or directory\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    "mkdir -p d/x e/y; printf -- 'd\\n--no-recursion\\n' > L; tar -cf a.tar -T L e; echo rc=$?; tar -tf a.tar",
    'rc=0\nd/\nd/x/\ne/\n',
    '',
    0,
  ],
  [
    "mkdir -p d/x e/y; printf -- '--no-recursion\\nd\\n--recursion\\ne\\n' > L; tar -cf a.tar -T L; echo rc=$?; tar -tf a.tar",
    'rc=0\nd/\ne/\ne/y/\n',
    '',
    0,
  ],
])('answers %s as GNU tar does', async (line, stdout, stderr, status) => {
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

// Outputs from GNU tar 1.35 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_tar.py.
it.each([
  [
    [['read', '/d/f', 'EACCES']],
    'mkdir d; printf a > d/f; printf b > d/g; tar -cf x.tar d; echo rc=$?; tar -tf x.tar',
    'rc=2\nd/\nd/g\n',
    'tar: d/f: Cannot open: Permission denied\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    [['read', '/d/f', 'EACCES']],
    'mkdir d; printf a > d/f; printf b > d/g; tar -cvf x.tar d; echo rc=$?',
    'd/\nd/g\nrc=2\n',
    'tar: d/f: Cannot open: Permission denied\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    [
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; tar -cf x.tar d; echo rc=$?',
    'rc=2\n',
    'tar: d: Cannot open: Permission denied\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    [
      ['write', '/d/f', 'EACCES'],
      ['create', '/d/f', 'EACCES'],
    ],
    'printf a > f; tar -cf t.tar f; mkdir d; tar -xf t.tar -C d; echo rc=$?',
    'rc=2\n',
    'tar: f: Cannot open: Permission denied\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    [
      ['readdir', '/d/e', 'EACCES'],
      ['read_tree', '/d/e', 'EACCES'],
    ],
    'mkdir -p d/e; printf a > d/e/f; printf b > d/g; tar -cvf x.tar d; echo rc=$?; tar -tf x.tar',
    'd/\nd/g\nrc=2\nd/\nd/g\n',
    'tar: d/e: Cannot open: Permission denied\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    [
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; printf b > g; tar -cf x.tar d g; echo rc=$?; tar -tf x.tar',
    'rc=2\ng\n',
    'tar: d: Cannot open: Permission denied\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    [
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; tar -cvf x.tar d; echo rc=$?; tar -tf x.tar',
    'rc=2\n',
    'tar: d: Cannot open: Permission denied\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    [
      ['readdir', '/d/e', 'EACCES'],
      ['read_tree', '/d/e', 'EACCES'],
    ],
    'mkdir -p d/e; tar -czf x.tgz d; echo rc=$?; tar -tzf x.tgz',
    'rc=2\nd/\n',
    'tar: d/e: Cannot open: Permission denied\ntar: Exiting with failure status due to previous errors\n',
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

// Outputs from GNU tar 1.35 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_tar_verbose.py.
it.each([
  [
    [
      ['read', '/g', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'printf a > f; printf b > g; printf c > h; test -e .arm; tar -cvf x.tar f g h 2>&1; echo rc=$?',
    'f\ntar: g: Cannot open: Permission denied\nh\ntar: Exiting with failure status due to previous errors\nrc=2\n',
    '',
    0,
  ],
  [
    [
      ['read', '/g', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'printf a > f; printf b > g; test -e .arm; tar -cvf x.tar f missing g 2>&1; echo rc=$?',
    'f\ntar: missing: Cannot stat: No such file or directory\ntar: g: Cannot open: Permission denied\ntar: Exiting with failure status due to previous errors\nrc=2\n',
    '',
    0,
  ],
  [
    [
      ['readdir', '/d', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d; printf a > d/f; printf b > g; test -e .arm; tar -cvf x.tar d g 2>&1; echo rc=$?',
    'tar: d: Cannot open: Permission denied\ng\ntar: Exiting with failure status due to previous errors\nrc=2\n',
    '',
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

it('matched follows only flags read with their operands', () => {
  const read = parseFlags({ create: true })
  if (read instanceof IOResult) throw new Error('tar refused its flags')
  const typed = { ...read, recursion: [false, true], carried: [null, 0], listsAt: [1] }
  expect(matched(typed, [2, 1])).toEqual({
    ...typed,
    recursion: [false, false, true],
    carried: [null, null, 0],
    listsAt: [2],
  })
  const bare = { ...read, unused: ["--exclude 'x'"] }
  expect(matched(bare, [1])).toEqual(bare)
  expect(matched(typed, [])).toEqual(typed)
})

it('lists and extracts past a large member', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const result = await ws.shell(
      'head -c 300000 /dev/zero > /data/zeros; seq 10 > /data/small; tar -cf /data/a.tar -C /data zeros small && tar -tf /data/a.tar && tar -xOf /data/a.tar small | tail -n 1 && tar -xOf /data/a.tar zeros | wc -c',
    )
    expect(new TextDecoder().decode(result.stdout)).toBe('zeros\nsmall\n10\n300000\n')
  } finally {
    await ws.close()
  }
})
