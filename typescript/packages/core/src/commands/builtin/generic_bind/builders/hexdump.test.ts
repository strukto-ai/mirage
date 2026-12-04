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
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'

const DEC = new TextDecoder()

async function shell(line: string): Promise<[number, string, string]> {
  const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const out = await ws.shell(line)
    return [out.exitCode, DEC.decode(out.stdout), DEC.decode(out.stderr)]
  } finally {
    await ws.close()
  }
}

describe('hexdump builder', () => {
  it('names files in the working directory with a format file and a dash', async () => {
    expect(
      await shell(
        `cd /d && printf '%s\\n' '1/1 "<%c>" "\\n"' > fmt && printf hi > ./- && echo no | hexdump -f fmt -`,
      ),
    ).toEqual([0, '<h>\n<i>\n', ''])
  })

  it('keeps the bytes of a format string', async () => {
    expect(await shell(`printf h > /d/a && hexdump -e '1/1 "é%c\\n"' /d/a`)).toEqual([
      0,
      'éh\n',
      '',
    ])
  })
})

// Outputs from util-linux 2.41.5 hd (debian:stable-slim), each line in a fresh
// directory: the canonical display unless a format is given, and hd naming
// itself in every diagnostic.
it.each([
  [
    "printf 'hello world, this is hd\\n' > f; hd f",
    '00000000  68 65 6c 6c 6f 20 77 6f  72 6c 64 2c 20 74 68 69  |hello world, thi|\n00000010  73 20 69 73 20 68 64 0a                           |s is hd.|\n00000018\n',
    '',
    0,
  ],
  [
    "printf 'hello\\n' > f; hd -x f",
    '0000000    6568    6c6c    0a6f                                        \n0000006\n',
    '',
    0,
  ],
  [
    "printf 'hello\\n' > f; hd -C f",
    '00000000  68 65 6c 6c 6f 0a                                 |hello.|\n00000006\n',
    '',
    0,
  ],
  [
    "printf 'hello world\\n' > f; hd -n 4 f",
    '00000000  68 65 6c 6c                                       |hell|\n00000004\n',
    '',
    0,
  ],
  [
    "printf 'hello world\\n' > f; hd -s 6 f",
    '00000006  77 6f 72 6c 64 0a                                 |world.|\n0000000c\n',
    '',
    0,
  ],
  ['hd < /dev/null; echo rc=$?', 'rc=0\n', '', 0],
  [
    "printf 'abc' | hd",
    '00000000  61 62 63                                          |abc|\n00000003\n',
    '',
    0,
  ],
  [
    'hd missing; echo rc=$?',
    'rc=1\n',
    'hd: missing: No such file or directory\nhd: all input file arguments failed\n',
    0,
  ],
  [
    "printf 'a' > f; hd f missing; echo rc=$?",
    '00000000  61                                                |a|\n00000001\nrc=1\n',
    'hd: missing: No such file or directory\n',
    0,
  ],
  [
    'hd -Z f; echo rc=$?',
    'rc=1\n',
    "hd: invalid option -- 'Z'\nTry 'hd --help' for more information.\n",
    0,
  ],
  ["printf 'hello\\n' > f; hd -e '\"%_p\"' f; echo", 'hel*\no.\n', '', 0],
  [
    "printf 'hello\\n' > f; hd -v f",
    '00000000  68 65 6c 6c 6f 0a                                 |hello.|\n00000006\n',
    '',
    0,
  ],
  [
    "printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' > f; hd f",
    '00000000  61 61 61 61 61 61 61 61  61 61 61 61 61 61 61 61  |aaaaaaaaaaaaaaaa|\n*\n00000030\n',
    '',
    0,
  ],
  [
    'hd -n; echo rc=$?',
    'rc=1\n',
    "hd: option requires an argument -- 'n'\nTry 'hd --help' for more information.\n",
    0,
  ],
  [
    "printf 'hello\\n' > f; hd -b f",
    '0000000 150 145 154 154 157 012                                        \n0000006\n',
    '',
    0,
  ],
  ['mkdir d; hd d; echo rc=$?', 'rc=0\n', 'hd: d: Is a directory\n', 0],
  ['hd <&-; echo rc=$?', 'rc=0\n', 'hd: hd: Bad file descriptor\n', 0],
] as [string, string, string, number][])(
  'hd is hexdump with the canonical display and its own name in %s',
  async (line, stdout, stderr, status) => {
    expect(await shell(`cd /d && ${line}`)).toEqual([status, stdout, stderr])
  },
)
