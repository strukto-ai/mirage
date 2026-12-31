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

import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { VFSName } from '../../types.ts'
import { HostFile } from '../../vfs/types.ts'
import { MountKey, StateKey, VFSStateKey } from './keys.ts'
import {
  readSnapshotTar,
  readTar as readFileTar,
  writeSnapshotTar,
  writeTar as writeFileTar,
} from './tar_io.ts'
import { BLOB_REF_KEY } from './constants.ts'
import { concat } from '../../stdlib/bytes.ts'
import { gzip } from '../../../tests/fixtures/gzip.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder('utf-8', { fatal: false })

/** One ustar member and the archive's end, as another archiver writes them. */
function tarOf(name: string, text: string): Uint8Array {
  const body = ENC.encode(text)
  const out = new Uint8Array(512 + Math.ceil(body.byteLength / 512) * 512 + 1024)
  out.set(ENC.encode(name), 0)
  out.set(ENC.encode(`${body.byteLength.toString(8).padStart(11, '0')}\0`), 124)
  out.fill(32, 148, 156)
  out[156] = 48
  out.set(ENC.encode('ustar\x0000'), 257)
  const sum = out.subarray(0, 512).reduce((total, byte) => total + byte, 0)
  out.set(ENC.encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148)
  out.set(body, 512)
  return out
}

describe('writeSnapshotTar / readSnapshotTar', () => {
  it('roundtrips a manifest with blobs', async () => {
    const manifest = {
      version: 2,
      mounts: [{ index: 0, prefix: '/m' }],
      cache: { limit: 0, entries: [] },
    }
    const blob = ENC.encode('hello')
    const blobs = { 'mounts/0/files/0.bin': blob }
    const tarBytes = await writeSnapshotTar(manifest as unknown as Record<string, unknown>, blobs)
    const resolved = (await readSnapshotTar(tarBytes)) as Record<string, unknown>
    expect(resolved.version).toBe(2)
    expect(resolved.mounts).toEqual([{ index: 0, prefix: '/m' }])
  })

  it('rejects bytes left in the manifest instead of serializing an object', async () => {
    const manifest = { nested: [ENC.encode('payload')] }
    await expect(writeSnapshotTar(manifest, {})).rejects.toThrow(/Bytes leftover in manifest/)
  })

  it('writes valid JSON as manifest.json inside the tar', async () => {
    const manifest = { version: 2, mounts: [], cache: { limit: 0, entries: [] } }
    const tarBytes = await writeSnapshotTar(manifest as Record<string, unknown>, {})
    expect(DEC.decode(tarBytes.subarray(0, 14))).toBe('manifest.json\0')
    const size = Number.parseInt(DEC.decode(tarBytes.subarray(124, 135)), 8)
    const parsed = JSON.parse(DEC.decode(tarBytes.subarray(512, 512 + size))) as Record<
      string,
      unknown
    >
    expect(parsed.version).toBe(2)
    expect(parsed).toHaveProperty('mounts')
    expect(parsed).toHaveProperty('cache')
  })

  it('supports gzip compression roundtrip', async () => {
    const manifest = { version: 2, mounts: [], cache: { limit: 0, entries: [] } }
    const tarBytes = await writeSnapshotTar(manifest as Record<string, unknown>, {}, 'gz')
    const resolved = (await readSnapshotTar(tarBytes, 'gz')) as Record<string, unknown>
    expect(resolved.version).toBe(2)
  })
})

describe('readSnapshotTar path-traversal defense', () => {
  it('rejects manifest referencing blob with parent traversal', async () => {
    const manifest = {
      version: 2,
      mounts: [
        {
          index: 0,
          prefix: '/m',
          vfs_state: {
            type: 'ram',
            files: { '/x': { [BLOB_REF_KEY]: '../../etc/passwd' } },
          },
        },
      ],
      cache: { limit: 0, entries: [] },
    }
    const tarBytes = tarOf('manifest.json', JSON.stringify(manifest))
    await expect(readSnapshotTar(tarBytes)).rejects.toThrow(/Unsafe blob path/)
  })

  it('rejects manifest referencing absolute blob path', async () => {
    const manifest = {
      version: 2,
      mounts: [
        {
          index: 0,
          prefix: '/m',
          vfs_state: {
            type: 'ram',
            files: { '/x': { [BLOB_REF_KEY]: '/abs/path' } },
          },
        },
      ],
      cache: { limit: 0, entries: [] },
    }
    const tarBytes = tarOf('manifest.json', JSON.stringify(manifest))
    await expect(readSnapshotTar(tarBytes)).rejects.toThrow(/Unsafe blob path/)
  })

  it('throws when manifest.json is missing from the tar', async () => {
    const tarBytes = tarOf('other.txt', 'x')
    await expect(readSnapshotTar(tarBytes)).rejects.toThrow(/manifest\.json/)
  })
})

describe('snapshot tars of disk files', () => {
  const diskManifest = (blob: string): Record<string, unknown> => ({
    [StateKey.MOUNTS]: [
      {
        [MountKey.VFS_STATE]: {
          [VFSStateKey.TYPE]: VFSName.DISK,
          [VFSStateKey.FILES]: { f: { [BLOB_REF_KEY]: blob } },
        },
      },
    ],
  })

  it('refuses a captured file replaced by a link', async () => {
    // The tar reads a disk file after the state named it, streamed or in
    // memory; a link put in its place since must not carry a host file in.
    const dir = await mkdtemp(join(tmpdir(), 'mirage-tar-'))
    try {
      const secret = join(dir, 'secret')
      await writeFile(secret, 'host')
      const captured = join(dir, 'f')
      await symlink(secret, captured)
      await expect(
        writeFileTar(join(dir, 's.tar'), diskManifest('b/f'), { 'b/f': new HostFile(captured) }),
      ).rejects.toThrow()
      await expect(
        writeSnapshotTar(diskManifest('b/f'), { 'b/f': new HostFile(captured) }),
      ).rejects.toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reads back a blob path tar spells otherwise', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mirage-tar-'))
    try {
      const blobs = { './b//f': ENC.encode('data') }
      const tarBytes = await writeSnapshotTar({ k: { [BLOB_REF_KEY]: './b//f' } }, blobs)
      expect(await readSnapshotTar(tarBytes)).toEqual({ k: ENC.encode('data') })
      const tar = join(dir, 's.tar')
      await writeFileTar(tar, diskManifest('./b//f'), blobs)
      const staging = join(dir, 'staging')
      await mkdir(staging)
      const state = (await readFileTar(tar, staging)) as Record<string, unknown>
      const mount = (state[StateKey.MOUNTS] as Record<string, Record<string, unknown>>[])[0]
      const files = mount?.[MountKey.VFS_STATE]?.[VFSStateKey.FILES] as Record<string, HostFile>
      expect(DEC.decode(await readFile(files.f?.path ?? ''))).toBe('data')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.each([
    ['a host path', '/etc/hosts'],
    ['nothing', null],
    ['bytes', [1]],
  ])('refuses a disk file that is %s, not a blob', async (_what, file) => {
    const manifest = {
      [StateKey.MOUNTS]: [
        {
          [MountKey.VFS_STATE]: {
            [VFSStateKey.TYPE]: VFSName.DISK,
            [VFSStateKey.FILES]: { f: file },
          },
        },
      ],
    }
    const tar = await writeSnapshotTar(manifest, { 'b/f': ENC.encode('data') })
    await expect(readSnapshotTar(tar)).rejects.toThrow('Manifest disk file names no blob: f')
  })

  it('refuses blob paths that name one member', async () => {
    const blobs = { 'b/f': ENC.encode('one'), './b//f': ENC.encode('two') }
    await expect(writeSnapshotTar({}, blobs)).rejects.toThrow(/name one member/)
  })

  it('reads a staged blob the manifest names elsewhere there too', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mirage-tar-'))
    try {
      const tar = join(dir, 's.tar')
      const manifest = { ...diskManifest('b/f'), cache: { [BLOB_REF_KEY]: 'b/f' } }
      await writeFileTar(tar, manifest, { 'b/f': ENC.encode('data') })
      const staging = join(dir, 'staging')
      await mkdir(staging)
      const state = (await readFileTar(tar, staging)) as Record<string, unknown>
      expect(state.cache).toEqual(ENC.encode('data'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps a staged blob inside the staging directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mirage-tar-'))
    try {
      const tar = join(dir, 's.tar')
      await writeFileTar(tar, diskManifest('b/f'), { 'b/f': ENC.encode('data') })
      const outside = join(dir, 'outside')
      await mkdir(outside)
      const staging = join(dir, 'staging')
      await mkdir(staging)
      await symlink(outside, join(staging, 'b'))
      await expect(readFileTar(tar, staging)).rejects.toThrow(/Unsafe blob path/)
      await expect(readFile(join(outside, 'f'))).rejects.toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('snapshot load budgets', () => {
  it.each([null, 'gz'] as const)('bounds the manifest and blobs for %s', async (compress) => {
    for (const [manifest, blobs] of [
      [{ padding: 'x'.repeat(128_000) }, {}],
      [{ blob: { [BLOB_REF_KEY]: 'b/f' } }, { 'b/f': new Uint8Array(128_000) }],
    ] as const) {
      const data = await writeSnapshotTar(manifest, blobs, compress)
      await expect(readSnapshotTar(data, compress, 32_768)).rejects.toThrow(
        'snapshot exceeds expanded size limit',
      )
    }
  })

  it('charges repeated and normalized references before retaining the blob', async () => {
    const manifest = {
      references: Array.from({ length: 16 }, () => ({ [BLOB_REF_KEY]: './b//f' })),
    }
    const data = await writeSnapshotTar(manifest, { 'b/f': new Uint8Array(16_384) })
    await expect(readSnapshotTar(data, null, 32_768)).rejects.toThrow(
      'snapshot exceeds expanded size limit',
    )
    const dir = await mkdtemp(join(tmpdir(), 'mirage-budget-'))
    try {
      const path = join(dir, 's.tar')
      await writeFileTar(path, manifest, { 'b/f': new Uint8Array(16_384) })
      await expect(readFileTar(path, dir, 32_768)).rejects.toThrow(
        'snapshot exceeds expanded size limit',
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('counts staged and held copies under the same budget', async () => {
    const manifest = {
      mounts: [{ vfs_state: { type: VFSName.DISK, files: { a: { [BLOB_REF_KEY]: 'b/f' } } } }],
      references: [{ [BLOB_REF_KEY]: 'b/f' }],
    }
    const dir = await mkdtemp(join(tmpdir(), 'mirage-budget-'))
    try {
      const path = join(dir, 's.tar')
      await writeFileTar(path, manifest, { 'b/f': new Uint8Array(16_384) })
      await expect(readFileTar(path, dir, 32_768)).rejects.toThrow(
        'snapshot exceeds expanded size limit',
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('accepts the exact restored-byte budget and refuses one byte less', async () => {
    const manifest = { references: Array.from({ length: 16 }, () => ({ [BLOB_REF_KEY]: 'b/f' })) }
    const data = await writeSnapshotTar(manifest, { 'b/f': new Uint8Array(1024) })
    const budget = ENC.encode(JSON.stringify(manifest, null, 2)).byteLength + 16 * 1024
    await expect(readSnapshotTar(data, null, budget)).resolves.toBeDefined()
    await expect(readSnapshotTar(data, null, budget - 1)).rejects.toThrow(
      'snapshot exceeds expanded size limit',
    )
  })
})

describe('snapshot metadata and manifest-reference limits', () => {
  it.each(['L', 'K', 'x', 'g'])(
    'bounds %s metadata before the tar engine retains it',
    async (kind) => {
      const text = kind === 'L' ? 'manifest.json\0'.padEnd(128_000, '\0') : '\0'.repeat(128_000)
      const meta = tarOf('././@LongLink', text)
      meta[156] = kind.charCodeAt(0)
      meta.fill(32, 148, 156)
      const sum = meta.subarray(0, 512).reduce((total, byte) => total + byte, 0)
      meta.set(ENC.encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148)
      const raw = concat([meta.subarray(0, meta.byteLength - 1024), tarOf('manifest.json', '{}')])
      for (const data of [raw, await gzip(raw)]) {
        await expect(readSnapshotTar(data, null, 32_768)).rejects.toThrow(
          'snapshot exceeds expanded size limit',
        )
      }
    },
  )

  it.each(['manifest.json', './manifest.json', '././manifest.json'])(
    'refuses %s as a blob target',
    async (path) => {
      const manifest = {
        padding: 'x'.repeat(16_384),
        references: Array.from({ length: 16 }, () => ({ [BLOB_REF_KEY]: path })),
      }
      const data = await writeSnapshotTar(manifest, {})
      for (const limit of [undefined, 32_768]) {
        await expect(readSnapshotTar(data, null, limit)).rejects.toThrow(
          'Manifest cannot reference itself as a blob',
        )
      }
    },
  )
})
