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

import { CacheKey, JobKey, MountKey, StateKey } from './keys.ts'
import { resolveManifest, splitManifestAndBlobs } from './manifest.ts'
import { readSnapshotTar, writeSnapshotTar } from './tar_io.ts'
import { BLOB_REF_KEY, FORMAT_VERSION } from './utils.ts'

// Mirrors python/tests/workspace/snapshot/test_manifest.py.

type AnyDict = Record<string, unknown>

function makeState(version: number): AnyDict {
  return {
    [StateKey.VERSION]: version,
    [StateKey.MIRAGE_VERSION]: '0.0.0',
    [StateKey.DEFAULT_SESSION_ID]: 's1',
    [StateKey.SESSIONS]: [],
    [StateKey.MOUNTS]: [],
    [StateKey.CACHE]: {
      [CacheKey.LIMIT]: 10,
      [CacheKey.MAX_DRAIN_BYTES]: null,
      [CacheKey.ENTRIES]: [],
    },
    [StateKey.JOBS]: [],
  }
}

describe.each([2, FORMAT_VERSION])('splitManifestAndBlobs (version %i)', (version) => {
  it('carries a key it never heard of through the tar', async () => {
    // The regression guard for the whole bug class: state grows a key,
    // nobody touches manifest.ts, and a tar snapshot still carries it.
    // An allowlist dropped such a key silently, with every in-memory
    // snapshot test still green (they never pass through here).
    const state = makeState(version)
    state.future_thing = { a: 1, b: ['c'] }

    const [manifest, blobs] = splitManifestAndBlobs(state)
    expect(manifest.future_thing).toEqual({ a: 1, b: ['c'] })

    const tar = await writeSnapshotTar(manifest, blobs)
    const restored = (await readSnapshotTar(tar)) as AnyDict
    expect(restored.future_thing).toEqual({ a: 1, b: ['c'] })
  })

  it('keeps every known key at its captured value', () => {
    const state = makeState(version)
    state[StateKey.TOOLS] = [{ name: 'pager', spec: 'pager', config: null }]
    state[StateKey.NODES] = { '/a': { target: '/b' } }
    state[StateKey.FINGERPRINTS] = [{ path: '/a', mount_prefix: '/' }]
    state[StateKey.LIVE_ONLY_MOUNTS] = ['/gmail']

    const [manifest] = splitManifestAndBlobs(state)

    expect(manifest[StateKey.TOOLS]).toEqual(state[StateKey.TOOLS])
    expect(manifest[StateKey.NODES]).toEqual(state[StateKey.NODES])
    expect(manifest[StateKey.FINGERPRINTS]).toEqual(state[StateKey.FINGERPRINTS])
    expect(manifest[StateKey.LIVE_ONLY_MOUNTS]).toEqual(['/gmail'])
    expect(manifest[StateKey.VERSION]).toBe(version)
    expect(manifest[StateKey.SESSIONS]).toEqual([])
  })

  it('stashes cache entry bytes as a blob reference', () => {
    const state = makeState(version)
    ;(state[StateKey.CACHE] as AnyDict)[CacheKey.ENTRIES] = [
      { key: '/a', [CacheKey.DATA]: new TextEncoder().encode('hello') },
    ]

    const [manifest, blobs] = splitManifestAndBlobs(state)

    const cache = manifest[StateKey.CACHE] as AnyDict
    const entries = cache[CacheKey.ENTRIES] as AnyDict[]
    const ref = (entries[0]?.[CacheKey.DATA] as AnyDict | undefined)?.[BLOB_REF_KEY]
    expect(typeof ref).toBe('string')
    expect(blobs[String(ref)]).toEqual(new TextEncoder().encode('hello'))
    // Sibling cache knobs survive the rewrite of the entries list.
    expect(cache[CacheKey.LIMIT]).toBe(10)
  })

  it('stashes job streams and writes empty ones as text', () => {
    const state = makeState(version)
    state[StateKey.JOBS] = [
      {
        [JobKey.ID]: 1,
        [JobKey.STDOUT]: new TextEncoder().encode('out'),
        [JobKey.STDERR]: new Uint8Array(0),
      },
    ]

    const [manifest, blobs] = splitManifestAndBlobs(state)

    const job = (manifest[StateKey.JOBS] as AnyDict[])[0]
    const ref = (job?.[JobKey.STDOUT] as AnyDict | undefined)?.[BLOB_REF_KEY]
    expect(blobs[String(ref)]).toEqual(new TextEncoder().encode('out'))
    expect(job?.[JobKey.STDERR]).toBe('')
  })

  it('rewrites mount VFS state instead of passing it through', () => {
    const state = makeState(version)
    state[StateKey.MOUNTS] = [
      {
        [MountKey.INDEX]: 0,
        [MountKey.PREFIX]: '/m',
        [MountKey.VFS_STATE]: {
          type: 'ram',
          files: { '/a.txt': new TextEncoder().encode('hi') },
        },
      },
    ]

    const [manifest, blobs] = splitManifestAndBlobs(state)

    const mount = (manifest[StateKey.MOUNTS] as AnyDict[])[0]
    const vfsState = mount?.[MountKey.VFS_STATE] as AnyDict | undefined
    const files = vfsState?.files as AnyDict | undefined
    const ref = (files?.['/a.txt'] as AnyDict | undefined)?.[BLOB_REF_KEY]
    expect(blobs[String(ref)]).toEqual(new TextEncoder().encode('hi'))
  })
})

describe.each([2, FORMAT_VERSION])('splitManifestAndBlobs mount files (version %i)', (version) => {
  it('round-trips all filenames and record keys in a disk snapshot', () => {
    const state = makeState(version)
    state[StateKey.MOUNTS] = [
      {
        [MountKey.INDEX]: 0,
        [MountKey.VFS_STATE]: { type: 'disk', files: { ['__proto__']: '/source' } },
      },
    ]
    const bytes = Uint8Array.of(12)
    const [manifest, blobs] = splitManifestAndBlobs(state)
    const restored = resolveManifest(manifest, (path) => {
      expect(blobs[path]).toBe('/source')
      return bytes
    }) as AnyDict
    const [mount] = restored[StateKey.MOUNTS] as [AnyDict]
    const vfs = mount[MountKey.VFS_STATE] as AnyDict
    expect(Object.entries(vfs.files as AnyDict)).toEqual([['__proto__', bytes]])
  })

  it.each([
    ['ram', 'files', '/m/'],
    ['opfs', 'files', '/o/'],
    ['redis', 'data', '/r/'],
    ['sql', 'files', '/s/'],
  ] as const)('round-trips %s files through numbered blobs', async (kind, directory, prefix) => {
    const state = makeState(version)
    const files = {
      '/a.txt': new TextEncoder().encode(`${kind} body`),
      '/sub/empty': new Uint8Array(),
    }
    state[StateKey.MOUNTS] = [
      {
        [MountKey.INDEX]: 0,
        [MountKey.PREFIX]: prefix,
        [MountKey.VFS_STATE]: { type: kind, files, dirs: ['/', '/sub'] },
      },
    ]
    const [manifest, blobs] = splitManifestAndBlobs(state)
    expect(blobs).toEqual({
      [`mounts/0/${directory}/0.bin`]: files['/a.txt'],
      [`mounts/0/${directory}/1.bin`]: files['/sub/empty'],
    })
    const [mount] = manifest[StateKey.MOUNTS] as [AnyDict]
    const refs = (mount[MountKey.VFS_STATE] as AnyDict).files as Record<
      string,
      Record<string, string>
    >
    for (const [path, bytes] of Object.entries(files)) {
      expect(blobs[String(refs[path]?.[BLOB_REF_KEY])]).toBe(bytes)
    }
    const restored = (await readSnapshotTar(await writeSnapshotTar(manifest, blobs))) as AnyDict
    expect(restored[StateKey.MOUNTS]).toEqual(state[StateKey.MOUNTS])
  })
})
