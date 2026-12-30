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
import { guardDispatch } from '@struktoai/mirage-core/workspace/abort'
import { PolicyDenied } from '@struktoai/mirage-core/policy/errors'
import { materialize } from '@struktoai/mirage-core/io/types'
import { ManualClock, runWithSystemClock } from '@struktoai/mirage-core/utils/clock'
import { HfAccountClient } from '@struktoai/mirage-core/core/hf_hub/client'
import type * as ClientModule from '@struktoai/mirage-core/core/hf_hub/transport'
import { parseEntry } from '@struktoai/mirage-core/core/hf_hub/tree_entry'
import type * as TreeModule from '@struktoai/mirage-core/core/hf_hub/tree'
import type * as RepoModule from '@struktoai/mirage-core/core/hf_hub/repo'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { Workspace } from '@struktoai/mirage-core/workspace/workspace/workspace'
import { downloadCmd } from '@struktoai/mirage-core/commands/cli/builtin/hf/download'
import { HfHubError } from '@struktoai/mirage-core/core/hf_hub/errors'

const hubBytesMock = vi.hoisted(() => vi.fn())
const fetchTreeMock = vi.hoisted(() => vi.fn())
const headCommitMock = vi.hoisted(() => vi.fn())

vi.mock('@struktoai/mirage-core/core/hf_hub/transport', async (orig) => ({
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
      new HfAccountClient({ token: 'hf_test', endpoint: 'https://huggingface.co' }),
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
    expect(new TextDecoder().decode(await materialize(out))).toBe(
      '✓ Downloaded\n  path: /work/out/a.txt\n',
    )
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
        new HfAccountClient({ token: 'hf_test', endpoint: 'https://huggingface.co' }),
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
      expect(await run({})).toBe(`✓ Downloaded\n  path: ${snapshot}/a.txt\n`)
      expect(await run({})).toBe(`✓ Downloaded\n  path: ${snapshot}/a.txt\n`)
      expect(await run({ dry_run: true, json: true })).toBe('[{"file": "a.txt", "size": "-"}]\n')
      expect(await run({ dry_run: true, force_download: true, json: true })).toBe(
        '[{"file": "a.txt", "size": "7.0"}]\n',
      )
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
      ['sub/b.json', parseEntry({ type: 'file', oid: 'oid-c', size: 1250, path: 'sub/b.json' })],
      ['café.txt', parseEntry({ path: 'café.txt' })],
      ['other.txt', parseEntry({ type: 'file', oid: 'oid-d', size: 1750, path: 'other.txt' })],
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
        new HfAccountClient({ token: 'hf_test', endpoint: 'https://huggingface.co' }),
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

  function cacheDownload(ws: { vfs: Files }, names: string[], revision = 'main') {
    const argv = ['acme/widget', ...names]
    return downloadCmd(
      new HfAccountClient({ token: 'hf_test', endpoint: 'https://huggingface.co' }),
      [],
      argv,
      {
        argv,
        flags: {
          cache_dir: PathSpec.fromStrPath('/work/cache'),
          max_workers: 1,
          quiet: true,
          revision,
        },
        stdin: null,
        cwd: PathSpec.fromStrPath('/'),
        env: {},
        vfs: ws.vfs,
      },
    )
  }

  it('keeps the new ref when an older download finishes last', async () => {
    const newer = 'e'.repeat(40)
    headCommitMock.mockResolvedValue(sha)
    fetchTreeMock
      .mockReset()
      .mockResolvedValueOnce(tree())
      .mockResolvedValueOnce(
        new Map([['a.txt', parseEntry({ type: 'file', path: 'a.txt', oid: 'changed' })]]),
      )
    const ws = new Workspace({ '/work': new RAMVFS() }, { mode: MountMode.WRITE })
    hubBytesMock.mockReset().mockImplementation(async (_account, url: string) => {
      if (url.endsWith(`/resolve/${sha}/a.txt`)) {
        headCommitMock.mockResolvedValue(newer)
        await cacheDownload(ws, ['a.txt'])
        return new TextEncoder().encode('old')
      }
      expect(url.endsWith(`/resolve/${newer}/a.txt`)).toBe(true)
      return new TextEncoder().encode('new')
    })
    try {
      await cacheDownload(ws, ['a.txt'])
      expect(fetchTreeMock).toHaveBeenNthCalledWith(1, expect.anything(), sha)
      expect(fetchTreeMock).toHaveBeenNthCalledWith(2, expect.anything(), newer)
      const layout = await ws.shell(
        'cd /work/cache/models--acme--widget && ' +
          `cat refs/main snapshots/${sha}/a.txt snapshots/${newer}/a.txt`,
      )
      expect(layout.stdoutText).toBe(`${newer}oldnew`)
    } finally {
      await ws.close()
    }
  })

  it.each([true, false])('waits for the other ref writer (released: %s)', async (release) => {
    fetchTreeMock.mockResolvedValue(tree())
    hubBytesMock.mockReset().mockResolvedValue(new TextEncoder().encode('content'))
    const ws = new Workspace({ '/work': new RAMVFS() }, { mode: MountMode.WRITE })
    const ref = '/work/cache/models--acme--widget/refs/main'
    const lock = PathSpec.fromStrPath(`${ref}.lock`)
    const clock = new ManualClock()
    vi.spyOn(clock, 'sleep').mockImplementation(async (seconds) => {
      clock.advance(seconds)
      expect(headCommitMock).toHaveBeenCalledTimes(1)
      if (release) await ws.vfs.rmdir(lock)
    })
    headCommitMock
      .mockReset()
      .mockResolvedValueOnce(sha)
      .mockImplementationOnce(async () => {
        expect(clock.monotonic()).toBeGreaterThan(0)
        expect(await ws.vfs.isDir(lock)).toBe(true)
        return sha
      })
    try {
      await ws.shell(`mkdir -p ${lock.virtual} && printf old > ${ref}`)
      const write = ws.vfs.write.bind(ws.vfs)
      vi.spyOn(ws.vfs, 'write').mockImplementation(async (path, data) => {
        if (PathSpec.fromStrPath(path).virtual === ref) expect(await ws.vfs.isDir(lock)).toBe(true)
        await write(path, data)
      })
      await runWithSystemClock(clock, () => cacheDownload(ws, ['a.txt']))
      expect(clock.monotonic()).toBeGreaterThan(0)
      expect(headCommitMock).toHaveBeenCalledTimes(release ? 2 : 1)
      expect(await ws.vfs.isDir(lock)).toBe(!release)
      expect((await ws.shell(`cat ${ref}`)).stdoutText).toBe(release ? sha : 'old')
    } finally {
      await ws.close()
    }
  })

  it('releases the created ref lock when postVfs denies mkdir', async () => {
    fetchTreeMock.mockResolvedValue(tree())
    hubBytesMock.mockReset().mockResolvedValue(new TextEncoder().encode('content'))
    headCommitMock.mockReset().mockResolvedValue(sha)
    const ws = new Workspace({ '/work': new RAMVFS() }, { mode: MountMode.WRITE })
    const ref = '/work/cache/models--acme--widget/refs/main'
    const lock = PathSpec.fromStrPath(`${ref}.lock`)
    const writes: string[] = []
    ws.policies.add({
      postVfs(ctx) {
        if (ctx.write && ctx.path.virtual === lock.virtual) {
          writes.push(ctx.call.name)
          if (ctx.call.name === 'mkdir') return { kind: 'deny', reason: 'lock creation refused' }
        }
        return null
      },
    })
    try {
      await expect(cacheDownload(ws, ['a.txt'])).rejects.toThrow(PolicyDenied)
      expect(writes).toEqual(['mkdir', 'rmdir'])
      expect(headCommitMock).toHaveBeenCalledTimes(1)
      expect(await ws.vfs.exists(lock)).toBe(false)
      expect(await ws.vfs.exists(PathSpec.fromStrPath(ref))).toBe(false)
    } finally {
      await ws.close()
    }
  })

  it('releases the lock after an abort during the final check', async () => {
    const stopped = new AbortController()
    fetchTreeMock.mockResolvedValue(tree())
    hubBytesMock.mockReset().mockResolvedValue(new TextEncoder().encode('content'))
    headCommitMock
      .mockReset()
      .mockResolvedValueOnce(sha)
      .mockImplementationOnce(() => {
        stopped.abort()
        throw stopped.signal.reason
      })
    const ws = new Workspace({ '/work': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const vfs = ws.vfs.over(guardDispatch(ws.vfs.dispatch, stopped.signal))
      await expect(cacheDownload({ vfs }, ['a.txt'])).rejects.toMatchObject({ name: 'AbortError' })
      expect(stopped.signal.aborted).toBe(true)
      const refs = PathSpec.fromStrPath('/work/cache/models--acme--widget/refs')
      expect(await ws.vfs.readdir(refs)).toEqual([])
    } finally {
      await ws.close()
    }
  })

  const gone = new HfHubError('gone', 404, 'RevisionNotFound')
  it.each([
    { revision: sha, heads: [sha], previous: false },
    { revision: 'main', heads: [''], previous: false },
    { revision: 'v1', heads: [sha, ''], previous: false },
    { revision: 'v1', heads: [sha, gone], previous: false },
    { revision: 'v1', heads: [sha, gone], previous: true },
  ] as const)(
    'keeps the cached file and leaves $revision unchanged with $heads (existing: $previous)',
    async ({ revision, heads, previous }) => {
      fetchTreeMock.mockResolvedValue(tree())
      hubBytesMock.mockReset().mockResolvedValue(new TextEncoder().encode('content'))
      headCommitMock.mockReset()
      for (const head of heads) {
        if (head instanceof Error) headCommitMock.mockRejectedValueOnce(head)
        else headCommitMock.mockResolvedValueOnce(head)
      }
      const ws = new Workspace({ '/work': new RAMVFS() }, { mode: MountMode.WRITE })
      const root = '/work/cache/models--acme--widget'
      const ref = `${root}/refs/${revision}`
      try {
        if (previous) await ws.shell(`mkdir -p ${root}/refs && printf old > ${ref}`)
        const [out, io] = (await cacheDownload(ws, ['a.txt'], revision)) ?? [null, null]
        const snapshot = heads[0] === '' ? revision : heads[0]
        const path = `${root}/snapshots/${snapshot}/a.txt`
        expect(new TextDecoder().decode(await materialize(out))).toBe(`${path}\n`)
        expect(io?.records?.map((r) => r.path.virtual)).toEqual([path])
        expect(headCommitMock).toHaveBeenCalledTimes(heads.length)
        expect(fetchTreeMock).toHaveBeenLastCalledWith(expect.anything(), snapshot)
        expect(hubBytesMock).toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining(`/resolve/${snapshot}/a.txt`),
        )
        expect(await ws.vfs.exists(PathSpec.fromStrPath(`${ref}.lock`))).toBe(false)
        if (previous) expect((await ws.shell(`cat ${ref}`)).stdoutText).toBe('old')
        else expect(await ws.vfs.exists(PathSpec.fromStrPath(ref))).toBe(false)
        expect((await ws.shell(`cat ${path}`)).stdoutText).toBe('content')
      } finally {
        await ws.close()
      }
    },
  )

  it.each([
    new HfHubError('denied', 403, 'RevisionNotFound'),
    new HfHubError('missing', 404),
    new HfHubError('unavailable', 503),
    new Error('timeout'),
  ])('propagates other errors during the ref recheck (%s)', async (error) => {
    fetchTreeMock.mockResolvedValue(tree())
    hubBytesMock.mockReset().mockResolvedValue(new TextEncoder().encode('content'))
    headCommitMock.mockReset().mockResolvedValueOnce(sha).mockRejectedValueOnce(error)
    const ws = new Workspace({ '/work': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await expect(cacheDownload(ws, ['a.txt'])).rejects.toBe(error)
      const ref = '/work/cache/models--acme--widget/refs/main'
      expect(await ws.vfs.exists(PathSpec.fromStrPath(ref))).toBe(false)
      expect(await ws.vfs.exists(PathSpec.fromStrPath(`${ref}.lock`))).toBe(false)
    } finally {
      await ws.close()
    }
  })

  it('keeps the previous ref for empty and failed snapshots', async () => {
    fetchTreeMock.mockResolvedValue(tree())
    headCommitMock.mockResolvedValue(sha)
    hubBytesMock.mockReset()
    hubBytesMock.mockResolvedValueOnce(new TextEncoder().encode('first'))
    hubBytesMock.mockRejectedValueOnce(new Error('second failed'))
    const ws = new Workspace({ '/work': new RAMVFS() }, { mode: MountMode.WRITE })
    const root = '/work/cache/models--acme--widget'
    try {
      await ws.shell(`mkdir -p ${root}/refs && printf old > ${root}/refs/main`)
      const [out] = (await cacheDownload(ws, ['missing1', 'missing2'])) ?? [null, null]
      expect(new TextDecoder().decode(await materialize(out))).toBe(`${root}/snapshots/${sha}\n`)
      expect(hubBytesMock).not.toHaveBeenCalled()
      expect((await ws.shell(`cat ${root}/refs/main`)).stdoutText).toBe('old')
      await expect(cacheDownload(ws, [])).rejects.toThrow('second failed')
      expect(hubBytesMock).toHaveBeenCalledTimes(2)
      expect((await ws.shell(`cat ${root}/refs/main`)).stdoutText).toBe('old')
    } finally {
      await ws.close()
    }
  })

  it('succeeds even if a snapshot filter selects nothing', async () => {
    expect(await download(['acme/widget'], { ...OUT, include: ['zzz*'] })).toBe(
      '✓ Downloaded\n  path: /work/out\n',
    )
    expect(hubBytesMock).not.toHaveBeenCalled()
  })

  it('previews a folder without transferring files', async () => {
    const names = ['acme/widget', 'sub/']
    expect(await download(names, { dry_run: true, json: true })).toBe(
      '[{"file": "sub/b.json", "size": "1.2K"}]\n',
    )
    expect(await download(names, { dry_run: true, quiet: true })).toBe('sub/b.json\n')
    expect(await download(names, { dry_run: true, format: 'agent' })).toBe(
      '[dry-run] Will download 1 files (out of 1) totalling 1.2K.\nfile\tsize\nsub/b.json\t1.2K\n',
    )
    expect(await download(names, { dry_run: true })).toBe(
      '[dry-run] Will download 1 files (out of 1) totalling 1.2K.\nFILE       SIZE\n---------- ----\nsub/b.json 1.2K\n',
    )
    expect(hubBytesMock).not.toHaveBeenCalled()
  })

  it('previews empty and unknown size selections', async () => {
    expect(await download(['acme/widget'], { dry_run: true, include: ['zzz*'] })).toBe(
      '[dry-run] Will download 0 files (out of 0) totalling 0.0.\nNo results found.\n',
    )
    expect(
      await download(['acme/widget', 'café.txt', 'other.txt'], { dry_run: true, json: true }),
    ).toBe('[{"file": "caf\\u00e9.txt", "size": "0.0"}, {"file": "other.txt", "size": "1.8K"}]\n')
    expect(hubBytesMock).not.toHaveBeenCalled()
  })

  it('prints the file or snapshot path for a relative destination', async () => {
    const flags = { local_dir: PathSpec.fromStrPath('./out', undefined, '/work'), quiet: true }
    expect(await download(['acme/widget', 'sub/b.json'], flags)).toBe('out/sub/b.json\n')
    expect(await download(['acme/widget', 'sub/'], flags)).toBe('/work/out\n')
  })

  it('needs somewhere to download into, having no home to default a cache under', async () => {
    await expect(download(['acme/widget'], {})).rejects.toThrow('--local-dir')
  })

  it('needs a workspace', async () => {
    await expect(download(['acme/widget'], OUT, { files: false })).rejects.toThrow('workspace')
  })

  it('prints the single file path under --quiet', async () => {
    expect(await download(['acme/widget', 'a.txt'], { ...OUT, quiet: true })).toBe(
      '/work/out/a.txt\n',
    )
  })

  it('refuses the upstream variadic line', async () => {
    await expect(
      download(['acme/widget', '*.json'], { ...OUT, include: ['*.txt'] }),
    ).rejects.toThrow('--include')
  })

  it.each(['include', 'exclude'])('refuses a folder with --%s before listing', async (flag) => {
    fetchTreeMock.mockClear()
    const result = download(['acme/widget', 'a.txt', 'sub/'], { [flag]: ['*.json'], dry_run: true })
    await expect(result).rejects.toThrow('with `--' + flag + '`')
    await expect(result).rejects.toMatchObject({ exitCode: 1 })
    expect(fetchTreeMock).not.toHaveBeenCalled()
  })

  it('fetches named files whatever --exclude says', async () => {
    expect(await download(['acme/widget', 'a.txt'], { ...OUT, exclude: ['*.txt'] })).toBe(
      '✓ Downloaded\n  path: /work/out/a.txt\n',
    )
    await download(['acme/widget', 'a.txt', 'b.txt'], { ...OUT, exclude: ['*.txt'] })
    expect(hubBytesMock).toHaveBeenCalledTimes(2)
  })

  it('fetches one named file without a pool, and refuses a pool under one for more', async () => {
    expect(await download(['acme/widget', 'a.txt'], { ...OUT, max_workers: 0 })).toBe(
      '✓ Downloaded\n  path: /work/out/a.txt\n',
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
    ).toBe(`✓ Downloaded\n  path: ${snapshot}/a.txt\n`)
  })

  it('names the snapshot by the revision when the Hub names no head commit', async () => {
    headCommitMock.mockResolvedValue('')
    const snapshot = '/work/cache/models--acme--widget/snapshots/main'
    expect(
      await download(['acme/widget', 'a.txt'], { cache_dir: PathSpec.fromStrPath('/work/cache') }),
    ).toBe(`✓ Downloaded\n  path: ${snapshot}/a.txt\n`)
  })
})
