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
import { Workspace } from '../../../workspace/workspace/workspace.ts'

// Outputs from glibc 2.41's getconf (debian:stable-slim), each line in a
// fresh directory. Mirrors test_getconf.py.
it.each([
  ['getconf PATH_MAX /', '4096\n', '', 0],
  ['getconf NAME_MAX /data', '255\n', '', 0],
  ['getconf PATH_MAX nope; echo rc=$?', '4096\nrc=0\n', '', 0],
  [
    'getconf PATH_MAX; echo rc=$?',
    'rc=2\n',
    'Usage: getconf [-v specification] variable_name [pathname]\n       getconf -a [pathname]\n',
    0,
  ],
  [
    'getconf ARG_MAX x; echo rc=$?',
    'rc=2\n',
    'Usage: getconf [-v specification] variable_name [pathname]\n       getconf -a [pathname]\n',
    0,
  ],
  ['getconf BOGUS; echo rc=$?', 'rc=2\n', "getconf: Unrecognized variable `BOGUS'\n", 0],
  ['getconf LONG_BIT', '64\n', '', 0],
  ['getconf CHAR_BIT', '8\n', '', 0],
  ['getconf INT_MAX', '2147483647\n', '', 0],
  ['getconf _POSIX_VERSION', '200809\n', '', 0],
  ['getconf POSIX_VERSION', '', "getconf: Unrecognized variable `POSIX_VERSION'\n", 2],
  ['getconf PAGE_SIZE', '4096\n', '', 0],
  ['getconf PAGESIZE', '4096\n', '', 0],
  ['getconf -a > /dev/null; echo rc=$?', 'rc=0\n', '', 0],
  ['getconf -a / > /dev/null; echo rc=$?', 'rc=0\n', '', 0],
  ['getconf -a nope > /dev/null; echo rc=$?', 'rc=0\n', '', 0],
  [
    'getconf -a x y; echo rc=$?',
    'rc=2\n',
    'Usage: getconf [-v specification] variable_name [pathname]\n       getconf -a [pathname]\n',
    0,
  ],
  ['getconf _NPROCESSORS_CONF > /dev/null; echo rc=$?', 'rc=0\n', '', 0],
  ['getconf -v x ARG_MAX; echo rc=$?', '2097152\nrc=0\n', '', 0],
  [
    'getconf ARG_MAX ARG_MAX ARG_MAX; echo rc=$?',
    'rc=2\n',
    'Usage: getconf [-v specification] variable_name [pathname]\n       getconf -a [pathname]\n',
    0,
  ],
])('answers %s as glibc does', async (line, stdout, stderr, status) => {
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
