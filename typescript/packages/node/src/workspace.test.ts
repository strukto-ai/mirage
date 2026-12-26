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

import { chmodSync, statSync, writeFileSync } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MountCore } from '@struktoai/mirage-core/mount/core'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { MountMode, PathSpec, ReadPolicy, WritePolicy } from '@struktoai/mirage-core/types'
import { Mount } from '@struktoai/mirage-core/workspace/mount/spec'
import { DiskAccessor } from './accessor/disk.ts'
import { DiskEventHook } from './core/disk/events/hook.ts'
import { DiskVFS } from './vfs/disk/disk.ts'
import { serve } from '../../core/tests/fixtures/simworld_server.ts'
import { GitHubRepo, TOKEN } from '../../core/tests/fixtures/github_repo.ts'
import { buildVfs } from './vfs/registry.ts'
import { conditionalS3, s3Vfs, tmpRoot } from '../tests/test-utils.ts'
import './runtime/python/local/runtime.ts'
import { Workspace } from './workspace.ts'

describe('@struktoai/mirage-node Workspace', () => {
  it.each([false, true])(
    'rmdir keeps the disk mount root (hidden file: %s)',
    async (withHiddenFile) => {
      const { root, cleanup } = tmpRoot('mirage-rmdir-')
      const ws = new Workspace({ '/data': new DiskVFS({ root }) }, { mode: MountMode.WRITE })
      try {
        const shell = await ws.shell('rmdir /data')
        expect(shell.exitCode).toBe(1)
        expect(new TextDecoder().decode(shell.stderr)).toBe(
          "rmdir: failed to remove '/data': Device or resource busy\n",
        )

        const hidden = join(root, 'hidden.txt')
        if (withHiddenFile) await writeFile(hidden, 'keep this file')
        const session = ws.createSession('boxed', {
          profile: { paths: { hide: ['/data/hidden.txt'] } },
        })
        const core = new MountCore(ws.vfs, { session })
        const child = join(root, 'empty')
        await mkdir(child)
        await core.rmdir('/data/empty')
        await expect(access(child)).rejects.toMatchObject({ code: 'ENOENT' })
        expect(await core.readdir('/data')).toEqual(['.', '..'])

        await expect(core.rmdir('/data')).rejects.toMatchObject({ code: 'EBUSY' })
        expect(statSync(root).isDirectory()).toBe(true)
        if (withHiddenFile) expect(await readFile(hidden, 'utf8')).toBe('keep this file')
      } finally {
        await ws.close()
        cleanup()
      }
    },
  )

  it('runs `echo hi` end-to-end', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    const res = await ws.shell('echo hi')
    expect(res.exitCode).toBe(0)
    expect(new TextDecoder().decode(res.stdout)).toBe('hi\n')
    await ws.close()
  })

  it.each([
    [
      '-maxdepth abc',
      "find: Expected a positive decimal integer argument to -maxdepth, but got 'abc'",
    ],
    [
      '-mindepth xx',
      "find: Expected a positive decimal integer argument to -mindepth, but got 'xx'",
    ],
    ["-size ''", 'find: invalid null argument to -size'],
    ['-size abc', "find: Invalid argument `abc' to -size"],
    ['-mtime abc', "find: invalid argument `abc' to `-mtime'"],
  ])('find %s exits 1 with a clean stderr instead of crashing', async (expr, message) => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    const res = await ws.shell(`find / ${expr}`)
    expect(res.exitCode).toBe(1)
    expect(new TextDecoder().decode(res.stderr)).toBe(`${message}\n`)
    await ws.close()
  })

  it.each([
    ["echo a '' b", 'a  b\n'],
    ['echo a "" b', 'a  b\n'],
  ])('keeps a quoted empty string as a real argument: %s', async (cmd, expected) => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    const res = await ws.shell(cmd)
    expect(res.exitCode).toBe(0)
    expect(new TextDecoder().decode(res.stdout)).toBe(expected)
    await ws.close()
  })
})

describe('@struktoai/mirage-node Workspace disk metadata', () => {
  function makeDiskWs(): { ws: Workspace; root: string; cleanup: () => void } {
    const { root, cleanup } = tmpRoot('mirage-node-meta-')
    writeFileSync(join(root, 'f.txt'), 'hello')
    const ws = new Workspace(
      { '/data': [new DiskVFS({ root }), MountMode.WRITE] },
      { mode: MountMode.WRITE },
    )
    return { ws, root, cleanup }
  }

  it('chmod 000 shows zero in ls -l but keeps owner access', async () => {
    const { ws, root, cleanup } = makeDiskWs()
    const c = await ws.shell('chmod 000 /data/f.txt')
    expect(c.exitCode).toBe(0)
    const ls = await ws.shell('ls -l /data')
    expect(ls.stdoutText).toContain('----------')
    expect(statSync(join(root, 'f.txt')).mode & 0o777).toBe(0o600)
    const cat = await ws.shell('cat /data/f.txt')
    expect(cat.exitCode).toBe(0)
    expect(cat.stdoutText).toBe('hello')
    await ws.close()
    cleanup()
  })

  // The link's name is on the mount the copy runs on, so the mount's own copy
  // writes it and keeps the mode GNU gives a new file.
  it('cp -b onto a link keeps the source mode', async () => {
    const { ws, root, cleanup } = makeDiskWs()
    await ws.shell('printf x > /data/src && chmod 755 /data/src && ln -s f.txt /data/link')
    const r = await ws.shell('cp -b /data/src /data/link && readlink /data/link~')
    expect([r.exitCode, r.stdoutText]).toEqual([0, 'f.txt\n'])
    expect(statSync(join(root, 'link')).mode & 0o777).toBe(0o755)
    await ws.close()
    cleanup()
  })

  it('relaxing chmod drops the stale residual overlay', async () => {
    const { ws, cleanup } = makeDiskWs()
    await ws.shell('chmod 000 /data/f.txt')
    await ws.shell('chmod 644 /data/f.txt')
    const st = (await ws.dispatch('stat', '/data/f.txt')) as { mode: number }
    expect(st.mode).toBe(0o644)
    expect(ws.namespace.metaFor('/data/f.txt')).toBeNull()
    await ws.close()
    cleanup()
  })

  it('shows an external chmod in ls -l', async () => {
    const { ws, root, cleanup } = makeDiskWs()
    chmodSync(join(root, 'f.txt'), 0o640)
    const ls = await ws.shell('ls -l /data')
    expect(ls.stdoutText).toContain('-rw-r-----')
    await ws.close()
    cleanup()
  })

  it('overlays chown and renders owner/group in ls -l', async () => {
    const { ws, cleanup } = makeDiskWs()
    const c = await ws.shell('chown 500:nogroup /data/f.txt')
    expect(c.exitCode).toBe(0)
    const ls = await ws.shell('ls -l /data')
    expect(ls.stdoutText).toContain(' 500 nogroup ')
    await ws.close()
    cleanup()
  })
})

describe('fresh github mount', () => {
  let githubOrigin: string

  beforeAll(async () => {
    githubOrigin = await serve('github')
  })

  // A fresh github mount lists the tree once, then pays one check of the head
  // per command while nothing changes, and one check plus one walk after a
  // change outside mirage.
  it('checks a fresh github mount by its head once per command', async () => {
    const repo = new GitHubRepo(githubOrigin)
    await repo.create({ 'docs/a.txt': 'a\n', 'docs/b.txt': 'b\n' })
    const vfs = await buildVfs('github', {
      token: TOKEN,
      owner: repo.owner,
      repo: repo.name,
      ref: 'main',
      base_url: repo.run.url,
    })
    const ws = new Workspace({
      '/gh': new Mount(vfs, { mode: MountMode.READ, read: { policy: ReadPolicy.FRESH, ttl: 600 } }),
    })
    const ls = async (): Promise<[string, number[]]> => {
      await repo.run.recordRequests()
      const result = await ws.shell('ls /gh/docs')
      expect([result.exitCode, new TextDecoder().decode(result.stderr)]).toEqual([0, ''])
      return [new TextDecoder().decode(result.stdout), await repo.counts()]
    }
    try {
      expect(await ls()).toEqual(['a.txt\nb.txt\n', [0, 1, 0]])
      expect(await ls()).toEqual(['a.txt\nb.txt\n', [1, 0, 0]])
      await repo.commit({ 'docs/c.txt': 'c\n' })
      expect(await ls()).toEqual(['a.txt\nb.txt\nc.txt\n', [1, 1, 0]])
    } finally {
      await ws.close()
      await repo.run.close()
    }
  })
})

describe('a host folder removal reported by the disk watcher', () => {
  const decoder = new TextDecoder()
  let root: string
  let ws: Workspace

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'mirage-events-push-'))
    ws = new Workspace({ '/d': new DiskVFS({ root }) }, { mode: MountMode.READ })
  })

  afterEach(async () => {
    await ws.close()
    await rm(root, { recursive: true, force: true })
  })

  it('leaves nothing listed after a host rm -r reported children first', async () => {
    // A host `rm -r` arrives as one `deleted` per path, children first; each
    // level's listing is gone by the time its own event arrives, except an
    // empty folder's, which only its own event clears.
    await mkdir(join(root, 'day', 'sub'), { recursive: true })
    await mkdir(join(root, 'day', 'empty'))
    await writeFile(join(root, 'day', 'sub', 'a.txt'), 'a')
    await writeFile(join(root, 'day', 'b.txt'), 'b')
    expect(decoder.decode((await ws.shell('ls /d/day/sub')).stdout)).toContain('a.txt')
    expect((await ws.shell('ls /d/day/empty')).exitCode).toBe(0)
    expect(decoder.decode((await ws.shell('ls /d/day')).stdout)).toContain('b.txt')

    const removed = [
      join(root, 'day', 'sub', 'a.txt'),
      join(root, 'day', 'sub'),
      join(root, 'day', 'empty'),
      join(root, 'day', 'b.txt'),
      join(root, 'day'),
    ]
    await rm(join(root, 'day'), { recursive: true, force: true })
    const hook = new DiskEventHook(new DiskAccessor(root))
    const mountRoot = new PathSpec({ virtual: '/d', directory: '/d', vfsPath: '' })
    for (const removedPath of removed) {
      for (const change of await hook.toEvents(mountRoot, 'deleted', { src_path: removedPath })) {
        await ws.notify(change)
      }
    }

    expect((await ws.shell('ls /d/day/sub')).exitCode).not.toBe(0)
    expect((await ws.shell('ls /d/day/empty')).exitCode).not.toBe(0)
    expect((await ws.shell('ls /d/day')).exitCode).not.toBe(0)
  })
})

describe('the write policy at the workspace entry points', () => {
  const built: Workspace[] = []
  function track(ws: Workspace): Workspace {
    built.push(ws)
    return ws
  }
  afterEach(async () => {
    for (const ws of built.splice(0).reverse()) await ws.close()
  })

  it.each([
    ['names', { cache: {} }, s3Vfs, 'conditional', WritePolicy.CONDITIONAL],
    ['cannot honour', {}, () => new RAMVFS(), 'conditional', 'ram does not'],
    [
      'inherits',
      { write: WritePolicy.CONDITIONAL, cache: {} },
      s3Vfs,
      undefined,
      WritePolicy.CONDITIONAL,
    ],
    [
      'inherits on null',
      { write: WritePolicy.CONDITIONAL, cache: {} },
      s3Vfs,
      null,
      WritePolicy.CONDITIONAL,
    ],
    ['keeps nothing', { cache: { limit: 0 } }, s3Vfs, 'conditional', 'caches reads'],
    ['no cache', {}, s3Vfs, 'conditional', 'caches reads'],
  ] as const)(
    'judges an added mount on its write policy: %s',
    (_name, options, vfs, write, expected) => {
      // The wire string, not the enum: the programmatic entry point coerces first.
      const ws = track(new Workspace({}, { mode: MountMode.WRITE, ...options }))
      const add = () => ws.addMount('/m', vfs(), MountMode.WRITE, undefined, null, undefined, write)
      if (expected === WritePolicy.CONDITIONAL) expect(add().write).toBe(expected)
      else expect(add).toThrow(expected)
    },
  )

  it('keeps the host-built mounts unconditional under a conditional default', async () => {
    const ws = track(
      new Workspace(
        { '/s3': s3Vfs() },
        { cache: {}, mode: MountMode.WRITE, write: WritePolicy.CONDITIONAL },
      ),
    )
    expect(ws.mount('/s3/').write).toBe(WritePolicy.CONDITIONAL)
    for (const prefix of ['/dev/', '/', '/.bash_history/', '/usr/bin/']) {
      expect(ws.mount(prefix).write, prefix).toBe(WritePolicy.UNCONDITIONAL)
    }
    expect((await ws.shell('echo x > /dev/null')).exitCode).toBe(0)
  })

  it('refuses a conditional mount when the cache keeps nothing', () => {
    // A zero cache limit keeps nothing, so no write would have a version.
    expect(() => new Workspace({ '/s3': conditionalS3() }, { cache: { limit: 0 } })).toThrow(
      'caches reads',
    )
  })
})

describe('a host scan', () => {
  it('finds what an ended program left running', async () => {
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: { laptop: { provider: 'host' } } },
    )
    const spawn =
      'import subprocess as s; ' +
      "s.Popen(['sleep', '30'], stdin=s.DEVNULL, stdout=s.DEVNULL, stderr=s.DEVNULL)"
    try {
      expect((await ws.shell(`python3 -c "${spawn}"`)).exitCode).toBe(0)
      const said = await ws.shell('ps --machine=laptop -o machine=,pid=,args=')
      const held = said.stdoutText
        .split('\n')
        .map((line) => line.trim().split(/\s+/))
        .filter((row) => row.slice(2).join(' ') === 'sleep 30')
      expect(held.map((row) => row[0])).toEqual(['host:laptop'])
      const ran = ws.processTable
        .records()
        .filter((p) => p.machinePid !== null)
        .map((p) => `${p.machine.toString()} ${p.machineInstance ?? ''}`)
      expect(new Set(ran)).toEqual(new Set([`host:laptop ${hostname()}`]))
      expect((await ws.machines()).map((m) => m.name.toString())).toEqual([
        `host:${hostname()}`,
        'host:laptop',
      ])
      expect((await ws.doctor()).map((f) => [f.name.toString(), f.check, f.state])).toEqual([
        [`host:${hostname()}`, 'reachable', 'ok'],
        ['host:laptop', 'reachable', 'ok'],
      ])
      expect((await ws.shell(`kill -9 ${held[0]?.[1] ?? ''}`)).exitCode).toBe(0)
    } finally {
      await ws.close()
    }
  })

  it('finds a program on any host entry', async () => {
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: { one: { provider: 'host' }, two: { provider: 'host' } } },
    )
    const program = "python3 -c 'import time; time.sleep(30)'"
    try {
      await ws.shell(`${program} &`, { machine: 'two' })
      const found = (await ws.shell('pgrep -a python3')).stdoutText
      expect(found).toContain(program)
      expect(found.trim().split(/\s+/).at(-1)).toBe('host:two')
      const said = await ws.shell('ps --machine=two -o machine=,args=')
      expect(said.stdoutText.trim().split(/\s+/)[0]).toBe('host:two')
      expect((await ws.shell('pkill -x python3')).exitCode).toBe(0)
    } finally {
      await ws.close()
    }
  })
})

const IGNORES_TERM =
  "import signal; signal.signal(15, signal.SIG_IGN); print('up', flush=True); signal.pause()"

// A shell is gone at the TERM; a program that ignores it ends of the KILL.
it.each([
  [['bash', '-c', 'echo up; sleep 30'], [15], 143],
  [['python3', '-c', IGNORES_TERM], [15, 9], 137],
])('a killed spawned command ends and is logged alike: %j', async (argv, signals, status) => {
  const ws = new Workspace(
    { '/': new RAMVFS() },
    { mode: MountMode.EXEC, machines: { laptop: { provider: 'host' } } },
  )
  try {
    const child = ws.spawn({ argv })
    const said = await child.stdout[Symbol.asyncIterator]().next()
    expect(new TextDecoder().decode(said.value as Uint8Array)).toBe('up\n')
    for (const signal of signals) child.terminate(signal)
    expect((await child.wait()).exit).toBe(status)
    expect((await ws.history()).at(-1)?.exit_code).toBe(status)
  } finally {
    await ws.close()
  }
})
