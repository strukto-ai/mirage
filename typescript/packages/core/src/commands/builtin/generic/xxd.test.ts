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

import { IOResult, materialize, type ByteSource } from '../../../io/types.ts'
import { MountMode, PathSpec } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import type { Context } from '../../types.ts'
import { parseFlags, xxdGeneric } from './xxd.ts'
import { FaultRAM } from '../../../test-utils.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()
const DATA = ENC.encode('defgh')
const F = new PathSpec({ virtual: '/f', directory: '/', vfsPath: 'f', rawPath: '/f' })

function ctx(flags: Record<string, unknown>, stdin: Uint8Array | null = null): Context {
  return { flags, stdin } as unknown as Context
}

// What xxd's builder does: read the counts, then dump.
async function xxd(
  paths: PathSpec[],
  context: Context,
  read: (p: PathSpec) => AsyncIterable<Uint8Array>,
): Promise<[ByteSource | null, IOResult]> {
  const parsed = parseFlags(context.flags)
  if (parsed instanceof IOResult) return [null, parsed]
  return xxdGeneric(parsed, paths, context, read)
}

async function* stream(): AsyncIterable<Uint8Array> {
  await Promise.resolve()
  yield DATA
}

async function* empty(): AsyncIterable<Uint8Array> {
  await Promise.resolve()
  yield new Uint8Array()
}

describe('xxd numbers', () => {
  // Mirrors python's test_parse_seek_reads_the_signs.
  it.each([
    ['2', { offset: 2, relative: false, back: false }],
    ['+2', { offset: 2, relative: true, back: false }],
    ['-2', { offset: 2, relative: false, back: true }],
    ['+-2', { offset: 2, relative: true, back: true }],
  ])('-s %j', (raw, seek) => {
    expect(parseFlags({ s: raw })).toMatchObject({ seek })
  })
})

describe('xxd -s', () => {
  // Mirrors python's test_a_dump_starts_its_addresses_at_the_seek.
  it.each([
    ['2', undefined, '00000002: 6667 68                                  fgh\n'],
    ['-2', '1', '00000003: 67                                       g\n'],
    ['10', undefined, ''],
    ['1', '0', ''],
    ['0', undefined, '00000000: 6465 6667 68                             defgh\n'],
  ])('-s %s -l %s', async (seek, limit, out) => {
    const flags = limit === undefined ? { s: seek } : { s: seek, args_l: limit }
    const [stdout, result] = await xxd([F], ctx(flags), stream)
    expect(DEC.decode(await materialize(stdout))).toBe(out)
    expect(result.exitCode).toBe(0)
  })

  // Mirrors python's test_a_seek_before_the_start_cannot_seek.
  it.each(['-10', '+-2'])('-s %s cannot seek', async (seek) => {
    const [stdout, result] = await xxd([F], ctx({ s: seek }), stream)
    expect([stdout, result.exitCode, DEC.decode(await materialize(result.stderr))]).toEqual([
      null,
      4,
      'xxd: Sorry, cannot seek.\n',
    ])
  })

  // Mirrors python's test_stdin_is_read_off_and_cannot_seek_back.
  it.each([
    ['2', 0, '00000002: 6667 68                                  fgh\n'],
    ['-2', 4, ''],
    ['10', 4, ''],
  ])('stdin -s %s', async (seek, code, out) => {
    const [stdout, result] = await xxd([], ctx({ s: seek }, DATA), empty)
    expect([DEC.decode(await materialize(stdout)), result.exitCode]).toEqual([out, code])
  })
})

describe('xxd -l', () => {
  // Mirrors python's test_parse_limit_reads_no_limit_for_a_negative_count.
  it.each([
    [undefined, null],
    ['2', 2],
    ['0', 0],
    ['x', 0],
    ['-1', null],
  ])('-l %j', (raw, limit) => {
    expect(parseFlags(raw === undefined ? {} : { args_l: raw })).toMatchObject({ limit })
  })
})

describe('xxd -c and -g', () => {
  // Mirrors python's test_a_direct_call_takes_integer_counts.
  it('takes integer counts from a direct call', async () => {
    const [stdout, result] = await xxd([F], ctx({ c: 4, g: 1 }), stream)
    expect(DEC.decode(await materialize(stdout))).toBe(
      '00000000: 64 65 66 67  defg\n00000004: 68           h\n',
    )
    expect(result.exitCode).toBe(0)
  })
})

// Outputs from xxd 2024-12-07 (vim) (debian:stable-slim), each line in a
// fresh directory. Mirrors test_xxd.py.
it.each([
  [
    "printf 'hello world\\n' > f; xxd f",
    '00000000: 6865 6c6c 6f20 776f 726c 640a            hello world.\n',
    '',
    0,
  ],
  ["printf 'hello world\\n' > f; xxd -p f", '68656c6c6f20776f726c640a\n', '', 0],
  [
    "printf 'hello world\\n' > f; xxd -c 4 f",
    '00000000: 6865 6c6c  hell\n00000004: 6f20 776f  o wo\n00000008: 726c 640a  rld.\n',
    '',
    0,
  ],
  [
    "printf 'hello world\\n' > f; xxd -g 1 f",
    '00000000: 68 65 6c 6c 6f 20 77 6f 72 6c 64 0a              hello world.\n',
    '',
    0,
  ],
  [
    "printf 'hello world\\n' > f; xxd -l 5 f",
    '00000000: 6865 6c6c 6f                             hello\n',
    '',
    0,
  ],
  [
    "printf 'hello world\\n' > f; xxd -s 6 f",
    '00000006: 776f 726c 640a                           world.\n',
    '',
    0,
  ],
  [
    "printf 'hello world\\n' > f; xxd -u f",
    '00000000: 6865 6C6C 6F20 776F 726C 640A            hello world.\n',
    '',
    0,
  ],
  [
    "printf 'hello world\\n' > f; xxd -b -l 2 f",
    '00000000: 01101000 01100101                                      he\n',
    '',
    0,
  ],
  [
    "printf 'hello world\\n' > f; xxd -i f",
    'unsigned char f[] = {\n  0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x77, 0x6f, 0x72, 0x6c, 0x64, 0x0a\n};\nunsigned int f_len = 12;\n',
    '',
    0,
  ],
  ["printf 'hello world\\n' > f; xxd -p f | xxd -r -p", 'hello world\n', '', 0],
  ["printf 'hello world\\n' > f; xxd f | xxd -r", 'hello world\n', '', 0],
  [
    "printf 'hello world\\n' > f; xxd -e f",
    '00000000: 6c6c6568 6f77206f 0a646c72           hello world.\n',
    '',
    0,
  ],
  [
    "printf 'hello world\\n' > f; xxd -o 16 -l 4 f",
    '00000010: 6865 6c6c                                hell\n',
    '',
    0,
  ],
  ['xxd nope; echo rc=$?', 'rc=2\n', 'xxd: nope: No such file or directory\n', 0],
  ["printf 'hello\\n' | xxd", '00000000: 6865 6c6c 6f0a                           hello.\n', '', 0],
  [
    "printf 'hello world\\n' > f; xxd -C -i f",
    'unsigned char F[] = {\n  0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x77, 0x6f, 0x72, 0x6c, 0x64, 0x0a\n};\nunsigned int F_LEN = 12;\n',
    '',
    0,
  ],
  [
    "printf 'hello world\\n' > f; xxd -n arr -i f",
    'unsigned char arr[] = {\n  0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x77, 0x6f, 0x72, 0x6c, 0x64, 0x0a\n};\nunsigned int arr_len = 12;\n',
    '',
    0,
  ],
  [
    "printf 'hello world\\n' > f; xxd -d -l 4 f",
    '00000000: 6865 6c6c                                hell\n',
    '',
    0,
  ],
  [
    "printf 'hello world\\n' > f; xxd -s -3 f",
    '00000009: 6c64 0a                                  ld.\n',
    '',
    0,
  ],
  [
    "printf 'hello world\\n' > f; xxd -c 0 f",
    '00000000: 6865 6c6c 6f20 776f 726c 640a            hello world.\n',
    '',
    0,
  ],
  ['xxd -r nope; echo rc=$?', 'rc=2\n', 'xxd: nope: No such file or directory\n', 0],
  ["printf 'abc' > f; xxd -l 0 f; echo rc=$?", 'rc=0\n', '', 0],
  ["printf 'abc' > f; xxd -c 2 -g 2 f", '00000000: 6162  ab\n00000002: 63    c\n', '', 0],
  [
    "printf 'abc' > f; xxd -c 300 f; echo rc=$?",
    'rc=1\n',
    'xxd: invalid number of columns (max. 256).\n',
    0,
  ],
  ["printf 'abc' > f; xxd -g 0 f", '00000000: 616263                            abc\n', '', 0],
  ["printf 'abc' > f; xxd -g 9 f", '00000000: 616263                             abc\n', '', 0],
  [
    "printf 'abc' > f; xxd -b -c 2 f",
    '00000000: 01100001 01100010  ab\n00000002: 01100011           c\n',
    '',
    0,
  ],
  [
    "printf 'abc' > f; xxd -e -g 2 f",
    '00000000: 6261   63                                abc\n',
    '',
    0,
  ],
  [
    "printf 'abc' > f; xxd -e -g 3 f; echo rc=$?",
    'rc=1\n',
    'xxd: number of octets per group must be a power of 2 with -e.\n',
    0,
  ],
  [
    "printf 'abc' > f; xxd -i -c 2 f",
    'unsigned char f[] = {\n  0x61, 0x62,\n  0x63\n};\nunsigned int f_len = 3;\n',
    '',
    0,
  ],
  ["printf 'abc' > f; xxd -i < f", '  0x61, 0x62, 0x63\n', '', 0],
  ["printf 'abc' > f; xxd -p -c 2 f", '6162\n63\n', '', 0],
  ["printf 'abc' > f; xxd -ps f", '616263\n', '', 0],
  ["printf 'abc' > f; xxd -plain f", '616263\n', '', 0],
  [
    "printf 'abc' > f; xxd -s 1 -l 1 f",
    '00000001: 62                                       b\n',
    '',
    0,
  ],
  [
    "printf 'abc' > f; xxd -s x f; echo rc=$?",
    '00000000: 6162 63                                  abc\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'abc' > f; xxd -o -1 f",
    'ffffffffffffffff: 6162 63                                  abc\n',
    '',
    0,
  ],
  [
    "printf 'abc' > f; xxd -o 0x10 f",
    '00000010: 6162 63                                  abc\n',
    '',
    0,
  ],
  ["printf 'abc' > f; xxd -d f", '00000000: 6162 63                                  abc\n', '', 0],
  [
    "printf 'abc' > f; xxd f out; cat out",
    '00000000: 6162 63                                  abc\n',
    '',
    0,
  ],
  ["printf 'abc' > f; xxd -p f | xxd -r -p > g; cat g", 'abc', '', 0],
  ["printf 'abc' > f; xxd f | xxd -r - g; cat g", 'abc', '', 0],
  [
    "printf '00000010: 6162 63  abc\\n' | xxd -r -s -16 > g; od -c g | head -1",
    '0000000   a   b   c\n',
    '',
    0,
  ],
  ["printf '6162\\n63\\n' | xxd -r -p", 'abc', '', 0],
  ["printf 'zz\\n' | xxd -r -p | od -c | head -1", '0000000\n', '', 0],
  ["printf 'abc' > f; xxd -u -p f", '616263\n', '', 0],
  [
    "printf 'abc' > f; xxd -bogus f; echo rc=$?",
    '00000000: 01100001 01100010 01100011                             abc\nrc=0\n',
    '',
    0,
  ],
  ['mkdir d; xxd d; echo rc=$?', 'rc=2\n', 'xxd: Is a directory\n', 0],
  ['mkdir -p /ghost; xxd /ghost; echo rc=$?', 'rc=2\n', 'xxd: Is a directory\n', 0],
  ['mkdir -p /data/rfdir; xxd /data/rfdir; echo rc=$?', 'rc=2\n', 'xxd: Is a directory\n', 0],
  [
    "printf 'hi\\n' > /data/xxd_od_in; mkdir /data/xxd_od; xxd /data/xxd_od_in /data/xxd_od; echo rc=$?",
    'rc=3\n',
    'xxd: /data/xxd_od: Is a directory\n',
    0,
  ],
  ["mkdir d; printf 'abc' > f; xxd d out; echo rc=$?", 'rc=2\n', 'xxd: Is a directory\n', 0],
  ['mkdir d; xxd -p d; echo rc=$?', 'rc=2\n', 'xxd: Is a directory\n', 0],
  [
    'mkdir d; xxd d out; echo rc=$?; ls; wc -c < out',
    'rc=2\nd\nout\n0\n',
    'xxd: Is a directory\n',
    0,
  ],
  [
    'mkdir d; printf zz > out; xxd d out; echo rc=$?; wc -c < out',
    'rc=2\n0\n',
    'xxd: Is a directory\n',
    0,
  ],
  ['printf ab > f; xxd f f; echo rc=$?; wc -c < f', 'rc=0\n0\n', '', 0],
  ['mkdir d; xxd -r d out; echo rc=$?; ls; wc -c < out', 'rc=0\nd\nout\n0\n', '', 0],
  ['mkdir d; printf zz > out; xxd -r d out; echo rc=$?; cat out', 'rc=0\nzz', '', 0],
  ['mkdir d; xxd -r -p d out; echo rc=$?; ls', 'rc=0\nd\nout\n', '', 0],
  ['mkdir d; xxd -r -s 3 d out; echo rc=$?; wc -c < out', 'rc=0\n0\n', '', 0],
  ['mkdir d; xxd -r d; echo rc=$?', 'rc=0\n', '', 0],
  ['mkdir d; xxd -r d -; echo rc=$?', 'rc=0\n', '', 0],
  [
    'printf abcdefgh > a; xxd -b -i a; xxd -u -s 2 a; xxd -b -c 4 a',
    'unsigned char a[] = {\n  0b01100001, 0b01100010, 0b01100011, 0b01100100, 0b01100101, 0b01100110,\n  0b01100111, 0b01101000\n};\nunsigned int a_len = 8;\n00000002: 6364 6566 6768                           cdefgh\n00000000: 01100001 01100010 01100011 01100100  abcd\n00000004: 01100101 01100110 01100111 01101000  efgh\n',
    '',
    0,
  ],
])('answers %s as xxd does', async (line, stdout, stderr, status) => {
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

// Outputs from xxd 2024-12-07 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_xxd.py.
it.each([
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; xxd f; echo rc=$?",
    'rc=2\n',
    'xxd: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; xxd -r f; echo rc=$?",
    'rc=2\n',
    'xxd: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; xxd -b f; echo rc=$?",
    'rc=2\n',
    'xxd: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; xxd -i f; echo rc=$?",
    'rc=2\n',
    'xxd: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; xxd f out; echo rc=$?",
    'rc=2\n',
    'xxd: f: Permission denied\n',
    0,
  ],
  [
    [
      ['write', '/d/o', 'EACCES'],
      ['create', '/d/o', 'EACCES'],
    ],
    "mkdir d; printf 'a\\n' > f; xxd f d/o; echo rc=$?",
    'rc=3\n',
    'xxd: d/o: Permission denied\n',
    0,
  ],
  [
    [
      ['write', '/d/o', 'EACCES'],
      ['create', '/d/o', 'EACCES'],
    ],
    "mkdir d; printf '00000000: 61\\n' > f; xxd -r f d/o; echo rc=$?",
    'rc=3\n',
    'xxd: d/o: Permission denied\n',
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
