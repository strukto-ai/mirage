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

import { FileType, MountMode, PathSpec } from '@struktoai/mirage-core/types'
import type { FlagValue } from '@struktoai/mirage-core/commands/spec/types'
import { describe, expect, it, vi } from 'vitest'
import { Files } from '@struktoai/mirage-core/workspace/files'
import { materialize } from '@struktoai/mirage-core/io/types'
import { HfAccountAccessor } from '@struktoai/mirage-core/accessor/hf_hub'
import type * as ClientModule from '@struktoai/mirage-core/core/hf_hub/client'
import { parseEntry } from '@struktoai/mirage-core/core/hf_hub/tree_entry'
import type * as TreeModule from '@struktoai/mirage-core/core/hf_hub/tree'
import type * as RepoModule from '@struktoai/mirage-core/core/hf_hub/repo'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { Workspace } from '@struktoai/mirage-core/workspace/workspace/workspace'
import { downloadCmd } from '@struktoai/mirage-core/commands/cli/builtin/hf/download'
import { ensureDir } from '@struktoai/mirage-core/commands/cli/operand'

const hubBytesMock = vi.hoisted(() => vi.fn())
const fetchTreeMock = vi.hoisted(() => vi.fn())
const headCommitMock = vi.hoisted(() => vi.fn())

vi.mock('@struktoai/mirage-core/core/hf_hub/client', async (orig) => ({
  ...(await orig<typeof ClientModule>()),
  hubBytes: hubBytesMock,
}))

vi.mock('@struktoai/mirage-core/core/hf_hub/repo', async (orig) => ({
  ...(await orig<typeof RepoModule>()),
  headCommit: headCommitMock,
}))

vi.mock('@struktoai/mirage-core/core/hf_hub/tree', async (orig) => ({
  ...(await orig<typeof TreeModule>()),
  fetchRepoTree: fetchTreeMock,
}))

function exists(code: string, path: string): Error {
  return Object.assign(new Error(path), { code })
}

describe('ensureDir', () => {
  it('tolerates a parent another worker just made', async () => {
    // A parallel download fans out over files that share parents, so two
    // workers can read the same parent as missing and then both create it.
    // The loser's EEXIST must not reject the whole Promise.all.
    const dirs = new Set<string>()
    const dispatch = async (op: string, spec: PathSpec) => {
      const path = spec.virtual
      if (op === 'stat') {
        // Yield here, so the second walk probes before the first has
        // created anything. Without it the two run to completion in turn
        // and the race the fix exists for never happens.
        await Promise.resolve()
        if (dirs.has(path)) return [{ name: path, type: FileType.DIRECTORY }, null]
        throw exists('ENOENT', path)
      }
      if (op === 'mkdir') {
        if (dirs.has(path)) throw exists('EEXIST', path)
        dirs.add(path)
        return [null, null]
      }
      throw new Error(`unexpected op ${op}`)
    }
    await Promise.all([
      ensureDir(new Files(dispatch as never), PathSpec.fromStrPath('/work/out')),
      ensureDir(new Files(dispatch as never), PathSpec.fromStrPath('/work/out')),
    ])
    expect([...dirs].sort()).toEqual(['/work', '/work/out'])
  })

  it('still reports a mkdir that failed for any other reason', async () => {
    const dispatch = (op: string, spec: PathSpec) => {
      if (op === 'stat') return Promise.reject(exists('ENOENT', spec.virtual))
      return Promise.reject(exists('EACCES', spec.virtual))
    }
    await expect(
      ensureDir(new Files(dispatch as never), PathSpec.fromStrPath('/work/out')),
    ).rejects.toThrow(/work/)
  })
})

describe('downloadCmd', () => {
  it('hands back the files it wrote as records with their paths', async () => {
    const written = new Map<string, Uint8Array>()
    const dirs = new Set(['/work'])
    const dispatch = (op: string, spec: PathSpec, kwargs: { data?: Uint8Array } = {}) => {
      const path = spec.virtual
      if (op === 'stat') {
        if (dirs.has(path)) return Promise.resolve([{ name: path, type: FileType.DIRECTORY }, null])
        return Promise.reject(exists('ENOENT', path))
      }
      if (op === 'mkdir') {
        dirs.add(path)
        return Promise.resolve([null, null])
      }
      if (op === 'write') {
        written.set(path, kwargs.data ?? new Uint8Array())
        return Promise.resolve([null, null])
      }
      return Promise.reject(new Error(`unexpected op ${op}`))
    }
    fetchTreeMock.mockResolvedValue(
      new Map([['a.txt', parseEntry({ type: 'file', oid: 'oid-a', size: 7, path: 'a.txt' })]]),
    )
    hubBytesMock.mockResolvedValue(new TextEncoder().encode('payload'))
    const [out, io] = (await downloadCmd(
      new HfAccountAccessor({ token: 'hf_test', endpoint: 'https://huggingface.co' }),
      [],
      ['acme/widget', 'a.txt'],
      {
        argv: ['acme/widget', 'a.txt'],
        flags: { local_dir: PathSpec.fromStrPath('/work/out') },
        stdin: null,
        cwd: PathSpec.fromStrPath('/'),
        env: {},
        vfs: new Files(dispatch as never),
      },
    )) ?? [null, null]
    expect([...written.keys()]).toEqual(['/work/out/a.txt'])
    expect(io?.records?.map((r) => r.path.virtual)).toEqual(['/work/out/a.txt'])
    expect(new TextDecoder().decode(await materialize(out))).toBe('/work/out/a.txt\n/work/out\n')
  })
})

describe('a download to the cache', () => {
  it('lays out blobs, a ref and snapshot links, and fetches a blob once', async () => {
    const sha = 'c'.repeat(40)
    fetchTreeMock.mockResolvedValue(
      new Map([['a.txt', parseEntry({ type: 'file', oid: 'oid-a', size: 7, path: 'a.txt' })]]),
    )
    hubBytesMock.mockReset()
    hubBytesMock.mockResolvedValue(new TextEncoder().encode('payload'))
    headCommitMock.mockResolvedValue(sha)
    const ws = new Workspace({ '/work': new RAMVFS() }, { mode: MountMode.WRITE })
    const run = async (flags: Record<string, unknown>): Promise<string> => {
      const [out] = (await downloadCmd(
        new HfAccountAccessor({ token: 'hf_test', endpoint: 'https://huggingface.co' }),
        [],
        ['acme/widget', 'a.txt'],
        {
          argv: ['acme/widget', 'a.txt'],
          flags: { cache_dir: PathSpec.fromStrPath('/work/cache'), ...flags },
          stdin: null,
          cwd: PathSpec.fromStrPath('/'),
          env: {},
          vfs: ws.vfs,
        },
      )) ?? [null, null]
      return new TextDecoder().decode(await materialize(out))
    }
    try {
      const snapshot = `/work/cache/models--acme--widget/snapshots/${sha}`
      expect(await run({})).toBe(`${snapshot}/a.txt\n${snapshot}\n`)
      expect(await run({})).toBe(`${snapshot}/a.txt\n${snapshot}\n`)
      await run({ force_download: true })
      // The second line found the blob and the link and fetched nothing; the
      // forced one fetched again.
      expect(hubBytesMock).toHaveBeenCalledTimes(2)
      const layout = await ws.shell(
        'cd /work/cache/models--acme--widget && find . | sort && cat refs/main && echo && cat snapshots/*/a.txt',
      )
      const lines = new TextDecoder().decode(layout.stdout).split('\n')
      expect(lines).toContain(`./snapshots/${sha}/a.txt`)
      expect(lines).toContain('./refs/main')
      expect(lines.some((line) => line.startsWith('./blobs/'))).toBe(true)
      expect(lines.slice(-2)).toEqual([sha, 'payload'])
    } finally {
      await ws.close()
    }
  })
})

// Mirrors python's test_download.py on what a download refuses and prints.
describe('what a download refuses and prints', () => {
  const sha = 'd'.repeat(40)
  const tree = () =>
    new Map([
      ['a.txt', parseEntry({ type: 'file', oid: 'oid-a', size: 1, path: 'a.txt' })],
      ['b.txt', parseEntry({ type: 'file', oid: 'oid-b', size: 1, path: 'b.txt' })],
    ])

  async function download(
    texts: string[],
    flags: Record<string, FlagValue>,
    { env = {}, files = true }: { env?: Record<string, string>; files?: boolean } = {},
  ): Promise<string> {
    fetchTreeMock.mockResolvedValue(tree())
    hubBytesMock.mockReset()
    hubBytesMock.mockResolvedValue(new TextEncoder().encode('x'))
    const ws = new Workspace({ '/work': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const [out] = (await downloadCmd(
        new HfAccountAccessor({ token: 'hf_test', endpoint: 'https://huggingface.co' }),
        [],
        texts,
        {
          argv: texts,
          flags,
          stdin: null,
          cwd: PathSpec.fromStrPath('/'),
          env,
          ...(files ? { vfs: ws.vfs } : {}),
        },
      )) ?? [null, null]
      return new TextDecoder().decode(await materialize(out))
    } finally {
      await ws.close()
    }
  }

  const OUT = { local_dir: PathSpec.fromStrPath('/work/out') }

  it('needs somewhere to download into, having no home to default a cache under', async () => {
    await expect(download(['acme/widget'], {})).rejects.toThrow('--local-dir')
  })

  it('needs a workspace', async () => {
    await expect(download(['acme/widget'], OUT, { files: false })).rejects.toThrow('workspace')
  })

  it('prints only the directory under --quiet', async () => {
    expect(await download(['acme/widget', 'a.txt'], { ...OUT, quiet: true })).toBe('/work/out\n')
  })

  it('refuses the upstream variadic line', async () => {
    await expect(
      download(['acme/widget', '*.json'], { ...OUT, include: ['*.txt'] }),
    ).rejects.toThrow('--include')
  })

  it('fetches a named file whatever --exclude says', async () => {
    expect(await download(['acme/widget', 'a.txt'], { ...OUT, exclude: ['*.txt'] })).toBe(
      '/work/out/a.txt\n/work/out\n',
    )
  })

  it('fetches one named file without a pool, and refuses a pool under one for more', async () => {
    expect(await download(['acme/widget', 'a.txt'], { ...OUT, max_workers: 0 })).toBe(
      '/work/out/a.txt\n/work/out\n',
    )
    await expect(
      download(['acme/widget', 'a.txt', 'b.txt'], { ...OUT, max_workers: 0 }),
    ).rejects.toThrow('Invalid value. max_workers must be greater than 0')
  })

  it('caches under HF_HUB_CACHE when the line names no directory', async () => {
    headCommitMock.mockResolvedValue(sha)
    const snapshot = `/work/hc/models--acme--widget/snapshots/${sha}`
    expect(
      await download(['acme/widget', 'a.txt'], {}, { env: { HF_HUB_CACHE: '/work/hc' } }),
    ).toBe(`${snapshot}/a.txt\n${snapshot}\n`)
  })

  it('names the snapshot by the revision when the Hub names no head commit', async () => {
    headCommitMock.mockResolvedValue('')
    const snapshot = '/work/cache/models--acme--widget/snapshots/main'
    expect(
      await download(['acme/widget', 'a.txt'], { cache_dir: PathSpec.fromStrPath('/work/cache') }),
    ).toBe(`${snapshot}/a.txt\n${snapshot}\n`)
  })
})
