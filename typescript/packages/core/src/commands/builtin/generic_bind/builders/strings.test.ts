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
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'

// Outputs from GNU binutils 2.44 (debian:stable-slim), each line in a fresh
// directory: a missing operand is `No such file`, a directory a warning, and
// -n is refused before any operand is read. Mirrors test_strings.py.
it.each([
  ["printf 'hello\\0wo\\0world!\\n' > f; strings f", 'hello\nworld!\n', '', 0],
  ["printf 'hello\\0wo\\0world!\\n' > f; strings -n 3 f", 'hello\nworld!\n', '', 0],
  ["printf 'hello\\0wo\\0world!\\n' > f; strings -f f", 'f: hello\nf: world!\n', '', 0],
  ["printf 'hello\\0wo\\0world!\\n' > f; strings -t d f", '      0 hello\n      9 world!\n', '', 0],
  ["printf 'hello\\0wo\\0world!\\n' > f; strings -o f", '      0 hello\n     11 world!\n', '', 0],
  ["printf 'hello\\0wo\\0world!\\n' > f; strings -t x f", '      0 hello\n      9 world!\n', '', 0],
  ['strings nope', '', "strings: 'nope': No such file\n", 1],
  ['mkdir d; strings d', '', "strings: Warning: 'd' is a directory\n", 1],
  [
    "printf 'hello\\0' > f; strings f nope; echo rc=$?",
    'hello\nrc=1\n',
    "strings: 'nope': No such file\n",
    0,
  ],
  [
    "printf 'hello\\0' > f; strings -n 0 f",
    '',
    'strings: minimum string length is too small: 0\n',
    1,
  ],
  ["printf 'hello\\0' > f; strings -n x f", '', 'strings: invalid integer argument x\n', 1],
  ["printf 'a\\tb c d e\\0' > f; strings -w f", 'a\tb c d e\n', '', 0],
  ["printf 'hello\\0world\\0' > f; strings -s , f", 'hello,world,', '', 0],
])('answers %s as GNU binutils does', async (line, stdout, stderr, status) => {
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
