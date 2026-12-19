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
import { onLog } from '../../../../test-utils.ts'
import { chunks } from '../../../../io/cooperative.ts'
import { ByteSpool } from '../../../../io/spool.ts'
import { type ByteSource, materialize } from '../../../../io/types.ts'
import { FileStat, MountMode, PathSpec } from '../../../../types.ts'
import { eacces } from '../../../../errors/fs.ts'
import type { Handed } from '../../../../vfs/types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { Ranged, Unread } from './tac.ts'

const DEC = new TextDecoder()

// Twin of test_tac_reads_a_long_file_back_in_windows.
it('reads a long file back in windows', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('seq 30000 > /data/long.txt')
    const result = await ws.shell('tac /data/long.txt | head -n 2; tac /data/long.txt | tail -n 1')
    expect(DEC.decode(result.stdout)).toBe('30000\n29999\n1\n')
  } finally {
    await ws.close()
  }
})

/** A RAM mount that keeps the range of every read of `big`. */
class Counted extends RAMVFS {
  readonly asked: [number, number | null][] = []

  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
    signal?: AbortSignal,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    if (path.virtual.endsWith('/big')) this.asked.push([offset, size])
    return super.read(path, handed, offset, size, signal)
  }
}

// Twin of test_tac_reads_each_window_of_a_large_file_in_one_request: tac
// reads an 8 MiB file back a window at a time, each window in one request
// that ends where the last began, 64 KiB twice and then four times larger, so
// the whole reversal costs six reads. A reader that stops after the first
// line leaves the rest unread: the first window, or the second too when the
// pipe has asked for it already.
it('reads each window of a large file in one request', async () => {
  const kib = 1024
  const mib = 1024 * kib
  const windows = [
    [8 * mib - 64 * kib, 64 * kib],
    [8 * mib - 128 * kib, 64 * kib],
    [8 * mib - 384 * kib, 256 * kib],
    [8 * mib - 1408 * kib, mib],
    [8 * mib - 5504 * kib, 4 * mib],
    [0, 8 * mib - 5504 * kib],
  ]
  const body = new TextEncoder().encode(
    Array.from({ length: mib }, (_, n) => `${String(n + 1).padStart(7, '0')}\n`).join(''),
  )
  const vfs = new Counted()
  await vfs.write(PathSpec.fromStrPath('/big'), body)
  const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
  try {
    const whole = await ws.shell('tac /data/big | wc -c')
    expect(DEC.decode(whole.stdout)).toBe(`${String(body.byteLength)}\n`)
    expect(vfs.asked).toEqual(windows)
    vfs.asked.length = 0
    const first = await ws.shell('tac /data/big | head -n 1')
    expect(DEC.decode(first.stdout)).toBe('1048576\n')
    expect([windows.slice(0, 1), windows.slice(0, 2)]).toContainEqual(vfs.asked)
  } finally {
    await ws.close()
  }
})

/** A RAM mount whose stat names a version and whose read takes one, keeping
 * the version each read of `big` was handed. */
class Pinned extends RAMVFS {
  readonly pins: (string | undefined)[] = []

  override async stat(path: PathSpec): Promise<FileStat> {
    const info = await super.stat(path)
    return new FileStat({ name: info.name, type: info.type, size: info.size, fingerprint: 'v1' })
  }

  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
    signal?: AbortSignal,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    if (path.virtual.endsWith('/big')) this.pins.push(handed?.version)
    return super.read(path, handed, offset, size, signal)
  }
}

// Twin of test_tac_holds_each_window_to_the_version_it_sized_the_file_by:
// each window tac reads is held to the version of the stat it sized the file
// by, so a store that checks one fails the read (EIO) rather than splice two
// versions of the file.
it('holds each window to the version it sized the file by', async () => {
  const body = new TextEncoder().encode(
    Array.from({ length: 40000 }, (_, n) => `${String(n + 1).padStart(7, '0')}\n`).join(''),
  )
  const vfs = new Pinned()
  await vfs.write(PathSpec.fromStrPath('/big'), body)
  const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
  try {
    const result = await ws.shell('tac /data/big | wc -c')
    expect(DEC.decode(result.stdout)).toBe(`${String(body.byteLength)}\n`)
    expect(vfs.pins).toEqual(['v1', 'v1', 'v1'])
  } finally {
    await ws.close()
  }
})

// Twin of test_tac_reports_a_missing_operand_and_goes_on.
it('reports a missing operand and goes on', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell("printf '1\\n2\\n' > /data/f.txt")
    const result = await ws.shell('tac /data/nosuch /data/f.txt')
    expect(DEC.decode(result.stdout)).toBe('2\n1\n')
    expect(DEC.decode(result.stderr)).toBe(
      "tac: failed to open '/data/nosuch' for reading: No such file or directory\n",
    )
  } finally {
    await ws.close()
  }
})

// Twin of test_a_range_emitted_short_fails_its_operand.
it('fails an operand whose emitted range reads back short', async () => {
  const shrunk = (
    _path: PathSpec,
    offset = 0,
    size: number | null = null,
  ): AsyncIterable<Uint8Array> =>
    chunks(new Uint8Array(990).fill(0x78).slice(offset, size === null ? undefined : offset + size))
  const errors = new ByteSpool()
  try {
    const ranged = new Ranged(shrunk, PathSpec.fromStrPath('/data/f'), 1000, errors)
    const served = await ranged.serve({ op: 'emit', offset: 0, size: 1000 })
    const failed = await materialize(served.output ?? null).catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(Unread)
    expect(((failed as Unread).error as { code?: string }).code).toBe('EIO')
  } finally {
    await errors.close()
  }
})

/** A RAM mount that reports permission bits, as a disk does, and refuses
 * the read of `locked`. */
class ModedRAM extends RAMVFS {
  override async stat(path: PathSpec): Promise<FileStat> {
    const info = await super.stat(path)
    return new FileStat({ name: info.name, type: info.type, size: info.size, mode: 0o200 })
  }

  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
    signal?: AbortSignal,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    if (path.virtual.endsWith('/locked')) return Promise.reject(eacces(path))
    return super.read(path, handed, offset, size, signal)
  }
}

// Twin of test_tac_opens_an_empty_file_a_store_may_refuse.
it('opens an empty file a store may refuse', async () => {
  const vfs = new ModedRAM()
  await vfs.write(PathSpec.fromStrPath('/locked'), new Uint8Array())
  const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
  try {
    const result = await ws.shell('tac /data/locked; echo rc=$?')
    expect(DEC.decode(result.stdout)).toBe('rc=1\n')
    expect(DEC.decode(result.stderr)).toBe(
      "tac: failed to open '/data/locked' for reading: Permission denied\n",
    )
  } finally {
    await ws.close()
  }
})

/** A RAM mount whose `gone` another writer removes right after its first
 * stat. */
class GoesAfterItsFirstStat extends RAMVFS {
  override async stat(path: PathSpec): Promise<FileStat> {
    const info = await super.stat(path)
    if (path.virtual.endsWith('/gone')) await super.unlink(path)
    return info
  }
}

// Twin of test_an_operand_removed_before_it_is_measured_fails_alone.
it('fails alone an operand removed before it is measured', async () => {
  const vfs = new GoesAfterItsFirstStat()
  await vfs.write(PathSpec.fromStrPath('/gone'), new TextEncoder().encode('x\ny\n'))
  await vfs.mkdir(PathSpec.fromStrPath('/d'))
  for (const n of [1, 2]) {
    await vfs.write(
      PathSpec.fromStrPath(`/d/f${String(n)}`),
      new TextEncoder().encode(`${String(n)}\n`),
    )
  }
  const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
  const measured: string[] = []
  const stop = onLog('mirage.commands.builtin.generic_bind.builders.tac', 'debug', (message) => {
    measured.push(message)
  })
  try {
    const result = await ws.shell('tac /data/gone /data/d/f1 /data/d/f2')
    expect(DEC.decode(result.stdout)).toBe('1\n2\n')
    expect(DEC.decode(result.stderr)).toBe(
      "tac: failed to open '/data/gone' for reading: No such file or directory\n",
    )
  } finally {
    stop()
    await ws.close()
  }
  expect(
    measured.filter((message) => message.includes('went before it was measured')),
  ).toHaveLength(1)
})
