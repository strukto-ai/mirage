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

import { compressionCases } from '../../../../tests/fixtures/compression.ts'
import { describe, expect, it } from 'vitest'
import { materialize } from '../../../io/types.ts'
import { MountMode, type PathSpec } from '../../../types.ts'
import type { Handed } from '../../../vfs/types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'

compressionCases('xz')

// "hello\n" as xz writes it, and as lzip writes it.
const HELLO_XZ = fromHex(
  'fd377a585a000004e6d6b44604c00a06210116000000000000000000aa308ea6' +
    '01000568656c6c6f0a000000a56097f194f6fde0000126063a933b0a1fb6f37d' +
    '010000000004595a',
)
const HELLO_LZIP = fromHex(
  '4c5a4950010c00341949ee8ddd3d3adfffffdd12000020303a36060000000000' + '00002a00000000000000',
)
const WARNING = 'Unsupported type of integrity check; not verifying file integrity'

function fromHex(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16))
}

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of data) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
  }
  return (crc ^ 0xffffffff) >>> 0
}

// An .xz stream's flags rewritten to name `check`, its header and footer
// CRCs made good again. Mirrors the Python test's _with_check.
function withCheck(stream: Uint8Array, check: number): Uint8Array {
  const out = Uint8Array.from(stream)
  const view = new DataView(out.buffer)
  out.set([0, check], 6)
  view.setUint32(8, crc32(out.subarray(6, 8)), true)
  const footer = out.length - 12
  out.set([0, check], footer + 8)
  view.setUint32(footer, crc32(out.subarray(footer + 4, footer + 10)), true)
  return out
}

function printf(data: Uint8Array): string {
  return `printf '${Array.from(data, (byte) => `\\x${byte.toString(16).padStart(2, '0')}`).join('')}'`
}

const concat = (...parts: Uint8Array[]): Uint8Array =>
  Uint8Array.from(parts.flatMap((part) => Array.from(part)))
const UNKNOWN = printf(withCheck(HELLO_XZ, 5))
const TWICE = printf(concat(withCheck(HELLO_XZ, 5), withCheck(HELLO_XZ, 5)))
const AFTER = printf(concat(HELLO_XZ, withCheck(HELLO_XZ, 5)))
const XZ = printf(HELLO_XZ)
const XZ_TWICE = printf(concat(HELLO_XZ, HELLO_XZ))
const BAD_CHECK = printf(
  Uint8Array.from(HELLO_XZ, (byte, index) => (index === 44 ? byte ^ 0xff : byte)),
)
const LZIP = printf(HELLO_LZIP)

// Pinned on xz 5.8.1: a check xz cannot verify is a warning (exit 2, the
// output kept, -q hiding it, -Q leaving the status alone); -v frames a line
// once the decoder has taken and made something; --single-stream leaves what
// follows the first stream unread; --ignore-check skips the check; and -v
// counts the input the decoder took, not what was read.
describe('xz decoder lines', () => {
  it.each([
    [
      `${UNKNOWN} > /d/u.xz; xz -d /d/u.xz; echo $?; ls /d; cat /d/u`,
      '2\nu\nhello\n',
      `xz: /d/u.xz: ${WARNING}\n`,
      0,
    ],
    [
      `${UNKNOWN} | xz -dcv`,
      'hello\n',
      `xz: (stdin): ${WARNING}\n(stdin): 72 B / 6 B > 9.999\n`,
      2,
    ],
    [
      `${AFTER} > /d/m.xz; xz -dcv /d/m.xz`,
      'hello\nhello\n',
      '/d/m.xz: 58.3 %, 84 B / 6 B > 9.999\n' +
        `xz: /d/m.xz: ${WARNING}\n` +
        '/d/m.xz: 144 B / 12 B > 9.999\n',
      2,
    ],
    [
      `${TWICE} | xz -dcv`,
      'hello\nhello\n',
      `xz: (stdin): ${WARNING}\n` +
        '(stdin): 84 B / 6 B > 9.999\n' +
        `xz: (stdin): ${WARNING}\n` +
        '(stdin): 144 B / 12 B > 9.999\n',
      2,
    ],
    [
      `${UNKNOWN} | head -c 40 | xz -dcv`,
      'hello',
      `xz: (stdin): ${WARNING}\n` +
        '(stdin): 40 B / 5 B = 8.000\n' +
        'xz: (stdin): Unexpected end of input\n' +
        '(stdin): 40 B / 5 B = 8.000\n',
      1,
    ],
    [`${UNKNOWN} | xz -dcq; echo $?`, 'hello\n2\n', '', 0],
    [
      `${UNKNOWN} | head -c 40 | xz -dcq; echo $?`,
      'hello1\n',
      'xz: (stdin): Unexpected end of input\n',
      0,
    ],
    [`${UNKNOWN} | head -c 40 | xz -dcqq; echo $?`, 'hello1\n', '', 0],
    [
      `${UNKNOWN} | xz -dcvQ; echo $?`,
      'hello\n0\n',
      `xz: (stdin): ${WARNING}\n(stdin): 72 B / 6 B > 9.999\n`,
      0,
    ],
    [`${UNKNOWN} | xz -dc --ignore-check; echo $?`, 'hello\n0\n', '', 0],
    ['mkdir /d/s; xz -Q /d/s; echo $?', '0\n', 'xz: /d/s: Is a directory, skipping\n', 0],
    [`${XZ} | head -c 13 | xz -dcv`, '', 'xz: (stdin): Unexpected end of input\n', 1],
    [
      `(${XZ}; printf junk) | xz -dcv`,
      'hello\n',
      '(stdin): 76 B / 6 B > 9.999\n' +
        'xz: (stdin): Unexpected end of input\n' +
        '(stdin): 76 B / 6 B > 9.999\n',
      1,
    ],
    [`${XZ_TWICE} | xz -dcv --single-stream`, 'hello\n', '(stdin): 72 B / 6 B > 9.999\n', 0],
    [`(${XZ}; printf junk) | xz -dc --single-stream`, 'hello\n', '', 0],
    [
      `${BAD_CHECK} | xz -dcv`,
      'hello\n',
      '(stdin): 52 B / 6 B = 8.667\n' +
        'xz: (stdin): Compressed data is corrupt\n' +
        '(stdin): 52 B / 6 B = 8.667\n',
      1,
    ],
    [`${BAD_CHECK} | xz -dc --ignore-check`, 'hello\n', '', 0],
    [`(${LZIP}; printf X) | xz -dcv`, 'hello\n', '(stdin): 42 B / 6 B = 7.000\n', 0],
    [`(${LZIP}; printf LX) | xz -dcv`, 'hello\n', '(stdin): 43 B / 6 B = 7.167\n', 0],
  ])('%s', async (line, stdout, stderr, code) => {
    const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
    const io = await ws.shell(line)
    await ws.close()
    expect([io.stdoutText, io.stderrText, io.exitCode]).toEqual([stdout, stderr, code])
  })
})

// Outputs from xz 5.8.1 (debian:stable-slim).
it.each([
  ['xz -qqv missing; echo rc=$?', 'rc=1\n', 'xz: missing: No such file or directory\n', 0],
  ['xz -qqvq missing; echo rc=$?', 'rc=1\n', '', 0],
  ['xz -qvq missing; echo rc=$?', 'rc=1\n', 'xz: missing: No such file or directory\n', 0],
  ['xz -vqq missing; echo rc=$?', 'rc=1\n', 'xz: missing: No such file or directory\n', 0],
])('%s counts each -q and -v in turn', async (line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data')
    const io = await ws.shell(line)
    expect([io.stdoutText, io.stderrText, io.exitCode]).toEqual([stdout, stderr, status])
  } finally {
    await ws.close()
  }
})

class TrickledRAM extends RAMVFS {
  override async *read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): AsyncGenerator<Uint8Array> {
    const data = await materialize(await super.read(path, handed, offset, size))
    for (let at = 0; at < data.length; at += 3) yield data.subarray(at, at + 3)
  }
}

it.each([
  ['xz f; xz -d f.xz; cat f', 'hello', ''],
  ['xz --format=lzma f; xz -d f.lzma; cat f', 'hello', ''],
  ['mv f f.xz; xz -d f.xz; echo rc=$?', 'rc=1\n', 'xz: f.xz: File format not recognized\n'],
])('%s knows a format whose header comes in pieces', async (line, stdout, stderr) => {
  const ws = new Workspace({ '/data': new TrickledRAM() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data; printf hello > f')
    const io = await ws.shell(line)
    expect([io.stdoutText, io.stderrText]).toEqual([stdout, stderr])
  } finally {
    await ws.close()
  }
})
