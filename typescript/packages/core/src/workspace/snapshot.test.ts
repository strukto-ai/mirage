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

import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'
import type { ConfigClient } from '../core/api/base.ts'
import { IndexType, type RedisIndexConfig } from '../cache/index/config.ts'
import {
  API_KEY as MCP_API_KEY,
  servedMcp,
  TITLE as MCP_TITLE,
  TOKEN as MCP_TOKEN,
} from '../../tests/fixtures/mcp_server.ts'
import { GWS } from '../commands/cli/builtin/gws/index.ts'
import { mcpCli } from '../commands/cli/mcp/index.ts'
import { openapiCli } from '../commands/cli/openapi/index.ts'
import { servedGraphQL, TOKEN as GRAPHQL_TOKEN } from '../../tests/fixtures/graphql_server.ts'
import { servedOpenapi, TITLE as OPENAPI_TITLE } from '../../tests/fixtures/openapi_server.ts'
import { registerCliSpec, unregisterCliSpec } from '../commands/cli/specs.ts'
import { PythonRuntime } from '../runtime/python/base.ts'
import { registerRuntime } from '../runtime/table.ts'
import type { OutputFn, RunResult } from '../runtime/types.ts'
import { CLI, CLIHandler } from '../commands/cli/types.ts'
import { CommandSpec } from '../commands/spec/types.ts'
import { IOResult } from '../io/types.ts'
import type { Policy } from '../policy/base.ts'
import { ALL_COMMANDS } from '../policy/constants.ts'
import { ScriptSource } from '../runtime/types.ts'
import { type JobResult } from '../execution/job/index.ts'
import { DEFAULT_READ_TTL, Limit, MountMode, ReadPolicy } from '../types.ts'
import { ManualClock } from '../utils/clock.ts'
import { VERSION } from '../version.ts'
import { BoxVFS } from '../vfs/box/box.ts'
import type { GoogleDriveConfig } from '../vfs/gdrive/config.ts'
import { RAMVFS, type RAMVFSState } from '../vfs/ram/ram.ts'
import { secretStr, REDACTED_SECRET } from '../vfs/secrets.ts'
import { HostFile, type VFSStateBase } from '../vfs/types.ts'
import { Mount } from './mount/spec.ts'
import { setCwd } from './session/shell_dirs.ts'
import { seedVar } from './session/state.ts'
import { splitManifestAndBlobs } from './snapshot/manifest.ts'
import {
  applyStateDict,
  buildMountArgs,
  restoresAsFreshRAM,
  savedVfsBuild,
  toStateDict,
} from './snapshot/state.ts'
import { readSnapshotTar, writeSnapshotTar } from './snapshot/tar_io.ts'
import type { CLISnapshot, MountSnapshot } from './snapshot/types.ts'
import { RAMWorkspaceStateStore } from './store/ram.ts'
import { ExecutionNode } from './types.ts'
import { Workspace } from './workspace/workspace.ts'
import { SessionProfile } from '../policy/profile.ts'
import { DEFAULT_PATH } from '../shell/constants.ts'

let tempDir: string

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'mirage-snapshot-'))
})

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

it('preserves effective mount index settings through snapshots', async () => {
  const ws = new Workspace(
    {
      '/first': new Mount(new RAMVFS(), { index: { ttl: 37 } }),
      '/default': new RAMVFS(),
    },
    { index: { ttl: 73 } },
  )
  try {
    const restored = await Workspace.fromState(await toStateDict(ws), {})
    try {
      for (const entry of restored.mounts()) {
        if (['/first/', '/default/'].includes(entry.prefix)) {
          const ttl = entry.prefix === '/default/' ? 73 : 37
          expect(entry.indexConfig?.ttl).toBe(ttl)
          expect(entry.indexStore.ttl).toBe(ttl)
        }
      }
    } finally {
      await restored.close()
    }
  } finally {
    await ws.close()
  }
})

it.each(['redis://localhost:6379/2', 'redis://user:secret@localhost:6379/2'])(
  'preserves Redis index settings and protects credentials (%s)',
  async (url) => {
    const config: RedisIndexConfig = {
      type: IndexType.REDIS,
      url,
      keyPrefix: 'test:index:',
      ttl: 91,
    }
    const ws = new Workspace({ '/data': new Mount(new RAMVFS(), { index: config }) }, {})
    try {
      const state = await toStateDict(ws)
      let overrides = {}
      if (url.includes('secret')) {
        expect(state.mounts.find((m) => m.prefix === '/data/')?.index_config?.url).toBe(
          REDACTED_SECRET,
        )
        await expect(buildMountArgs(state)).rejects.toThrow(/fresh index credentials/)
        overrides = { '/data': new Mount(new RAMVFS(), { index: config }) }
      }
      expect((await buildMountArgs(state, overrides)).mountArgs['/data/']?.options.index).toEqual(
        config,
      )
      const copied = await ws.copy()
      try {
        expect(copied.mounts().find((m) => m.prefix === '/data/')?.indexConfig).toEqual(config)
      } finally {
        await copied.close()
      }
    } finally {
      await ws.close()
    }
  },
)

// A Redis index that names no prefix keeps none through a snapshot, so the
// restored workspace's keys stay its own.
it('keeps a Redis index without a prefix its own', async () => {
  const config: RedisIndexConfig = {
    type: IndexType.REDIS,
    url: 'redis://localhost:6379/2',
    ttl: 91,
  }
  const ws = new Workspace({ '/data': new Mount(new RAMVFS(), { index: config }) }, {})
  try {
    const state = await toStateDict(ws)
    expect(state.mounts.find((m) => m.prefix === '/data/')?.index_config?.key_prefix).toBeNull()
    expect((await buildMountArgs(state)).mountArgs['/data/']?.options.index).toEqual(config)
  } finally {
    await ws.close()
  }
})

function buildWorkspace(): Workspace {
  const ram = new RAMVFS()
  return new Workspace({ '/data': ram }, { mode: MountMode.WRITE })
}

describe('toStateDict / applyStateDict', () => {
  it('roundtrips file content via snapshot + restore', async () => {
    const ws = buildWorkspace()
    await ws.shell('echo "hello" | tee /data/x.txt')
    const state = await toStateDict(ws)
    const ws2 = buildWorkspace()
    await applyStateDict(ws2, state)
    const r = await ws2.shell('cat /data/x.txt')
    expect(new TextDecoder().decode(r.stdout)).toBe('hello\n')
    await ws.close()
    await ws2.close()
  })

  it('restores history entries through snapshot + load', async () => {
    const ws = buildWorkspace()
    await ws.shell('echo "one"')
    await ws.shell('echo "two"')
    expect((await ws.history()).length).toBe(4)
    const path = join(tempDir, 'history.json')
    await ws.snapshot(path)
    const loaded = await Workspace.load(path, {
      mode: MountMode.WRITE,
    })
    const entries = await loaded.history()
    expect(entries.map((e) => e.command ?? e.stdout)).toEqual([
      'echo "one"',
      'one\n',
      'echo "two"',
      'two\n',
    ])
    await ws.close()
    await loaded.close()
  })

  it('restores cache entries even when every mount has redacted config', async () => {
    const ram = new RAMVFS()
    ;(ram as unknown as { cachesReads: boolean }).cachesReads = true
    const ws = new Workspace({ '/data': ram }, { cache: {}, mode: MountMode.WRITE })
    await ws.shell('echo "cached" | tee /data/x.txt > /dev/null')
    await ws.shell('cat /data/x.txt > /dev/null')
    const state = await toStateDict(ws)
    expect(state.cache.entries.length).toBeGreaterThan(0)
    for (const m of state.mounts) {
      Object.assign(m.vfs_state, { config: { token: '<REDACTED>' } })
    }

    const overrides: Record<string, RAMVFS> = {}
    for (const m of state.mounts) overrides[m.prefix] = new RAMVFS()
    const restored = await Workspace.fromState(state, { mode: MountMode.WRITE }, overrides)
    const cacheKeys = (
      restored as unknown as { cache: { snapshotEntries(): { key: string }[] } }
    ).cache
      .snapshotEntries()
      .map((e) => e.key)
    expect(cacheKeys.length).toBe(state.cache.entries.length)
    await ws.close()
    await restored.close()
  })

  // A mount saved with a redacted config comes back through an override,
  // and its content still loads into it, as Python's loop always has: a
  // redis mount's bytes were dropped here and kept there.
  it('loads the content of a mount handed back for a redacted config', async () => {
    const ws = buildWorkspace()
    await ws.shell('echo "kept" | tee /data/x.txt > /dev/null')
    const state = await toStateDict(ws)
    await ws.close()
    const overrides: Record<string, RAMVFS> = {}
    for (const m of state.mounts) {
      Object.assign(m.vfs_state, { config: { url: REDACTED_SECRET } })
      overrides[m.prefix] = new RAMVFS()
    }
    const restored = await Workspace.fromState(state, { mode: MountMode.WRITE }, overrides)
    try {
      const r = await restored.shell('cat /data/x.txt')
      expect(new TextDecoder().decode(r.stdout)).toBe('kept\n')
    } finally {
      await restored.close()
    }
  })

  it('loads a disk state into RAM without following a link', async () => {
    // A disk state names each file by host path and the load reads it
    // later: a link put in its place since must not carry a host file in,
    // the refusal lands before any mount loads, a RAM mount under its own
    // name still takes the files, and a mount keeping no content of its
    // own reads none of them.
    const captured = join(tempDir, 'captured')
    const secret = join(tempDir, 'secret')
    writeFileSync(captured, 'mine')
    writeFileSync(secret, 'host')
    class NotesRAM extends RAMVFS {
      constructor() {
        super()
        Object.defineProperty(this, 'name', { value: 'notes' })
      }
    }
    const notes = new NotesRAM()
    const ws = new Workspace(
      { '/a': new RAMVFS(), '/d': notes, '/s': new BoxVFS({ accessToken: 'fake' }) },
      { mode: MountMode.WRITE },
    )
    const read = async (path: string): Promise<string> =>
      new TextDecoder().decode(await ws.vfs.read(path))
    const state = await toStateDict(ws)
    for (const m of state.mounts) {
      const file = { '/d/': captured, '/s/': join(tempDir, 'gone') }[m.prefix]
      if (file !== undefined) {
        m.vfs_state = { type: 'disk', files: { 'sub/f': new HostFile(file) } } as never
      }
    }
    await applyStateDict(ws, state)
    expect(await read('/d/sub/f')).toBe('mine')
    await ws.vfs.write('/a/kept', 'live')
    rmSync(captured)
    symlinkSync(secret, captured)
    await expect(applyStateDict(ws, state)).rejects.toThrow()
    expect(await read('/a/kept')).toBe('live')
    expect(await read('/d/sub/f')).toBe('mine')
    await ws.close()
  })

  it('skips the .bash_history/ view mount from the snapshot', async () => {
    const ws = buildWorkspace()
    await ws.shell('echo "hi" | tee /data/x.txt')
    const state = await toStateDict(ws)
    for (const m of state.mounts) {
      expect(m.prefix).not.toBe('/.bash_history/')
    }
    await ws.close()
  })
})

describe('Workspace.snapshot / Workspace.load', () => {
  it('writes a snapshot file and loads it back', async () => {
    const ws = buildWorkspace()
    await ws.shell('echo "persistent" | tee /data/x.txt')
    const path = join(tempDir, 'snap.json')
    const size = await ws.snapshot(path)
    expect(size).toBeGreaterThan(0)

    const loaded = await Workspace.load(path, {
      mode: MountMode.WRITE,
    })
    const r = await loaded.shell('cat /data/x.txt')
    expect(new TextDecoder().decode(r.stdout)).toBe('persistent\n')
    await ws.close()
    await loaded.close()
  })

  it('rejects snapshots with an older unsupported format version', async () => {
    const ws = buildWorkspace()
    const state = await toStateDict(ws)
    state.version = 1
    await expect(
      Workspace.fromState(state, {
        mode: MountMode.WRITE,
      }),
    ).rejects.toThrow(/snapshot format/)
    await ws.close()
  })
})

// Twin of test_copy_rebuilds_the_machines_built_from_an_entry.
it('a copy rebuilds the machines built from an entry', async () => {
  const ws = new Workspace(
    { '/data': new RAMVFS() },
    {
      mode: MountMode.EXEC,
      machines: { py: { provider: 'in_process', runtime: 'monty', captures: ['@python'] } },
    },
  )
  const copied = await ws.copy()
  try {
    const io = await copied.shell("python3 -c 'print(6 * 7)'")
    expect([io.exitCode, new TextDecoder().decode(io.stdout)]).toEqual([0, '42\n'])
  } finally {
    await Promise.all([ws.close(), copied.close()])
  }
})

// Twin of test_copy_rebuilds_a_registered_runtime_by_the_key_it_names.
it('a copy rebuilds a runtime by the key it was named by', async () => {
  class Aliased extends PythonRuntime {
    readonly name: string = 'aliased-python'
    async interpret(
      _engine: unknown,
      _program: unknown,
      _ctx: unknown,
      output: OutputFn,
    ): Promise<RunResult> {
      await output(new TextEncoder().encode('ran\n'))
      return { exitCode: 0 }
    }
  }
  registerRuntime('py-engine', Aliased)
  const ws = new Workspace(
    { '/data': new RAMVFS() },
    { mode: MountMode.EXEC, machines: { py: { provider: 'in_process', runtime: 'py-engine' } } },
  )
  const copied = await ws.copy()
  try {
    const io = await copied.shell('python3 -c x')
    expect([io.exitCode, new TextDecoder().decode(io.stdout)]).toEqual([0, 'ran\n'])
  } finally {
    await Promise.all([ws.close(), copied.close()])
  }
})

// Twin of test_a_rebuilt_local_mount_keeps_its_walk_limit.
describe('a rebuilt RAM mount', () => {
  it.each([2, -1])('keeps its walk limit (%d)', async (limit) => {
    const ws = new Workspace(
      { '/d': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        commandLimits: { [ALL_COMMANDS]: new Limit({ walkLimit: limit }) },
      },
    )
    const copied = await ws.copy()
    const restored = await Workspace.fromState(await toStateDict(ws), {})
    try {
      expect([copied.mount('/d/').vfs.walkLimit, restored.mount('/d/').vfs.walkLimit]).toEqual([
        limit,
        limit,
      ])
    } finally {
      await Promise.all([ws.close(), copied.close(), restored.close()])
    }
  })
})

// Twin of test_an_override_naming_no_limits_keeps_the_saved_ones.
it.each([undefined, {}])(
  'keeps the saved limits for an override naming none (%o)',
  async (named) => {
    const ws = new Workspace({
      '/d': new Mount(new RAMVFS(), { commandLimits: { cat: new Limit({ maxBytes: 2 }) } }),
    })
    const state = await toStateDict(ws)
    await ws.close()
    const override = new Mount(new RAMVFS(), named === undefined ? {} : { commandLimits: named })
    const restored = await Workspace.fromState(state, {}, { '/d/': override })
    try {
      expect(restored.mount('/d/').commandLimits.get('cat')?.maxBytes).toBe(2)
    } finally {
      await restored.close()
    }
  },
)

describe('Workspace.copy', () => {
  it('creates an independent workspace with the same content', async () => {
    const ws = buildWorkspace()
    await ws.shell('echo "original" | tee /data/x.txt')
    const cp = await ws.copy()
    await cp.shell('echo "mutated" | tee /data/x.txt')
    const rOrig = await ws.shell('cat /data/x.txt')
    const rCopy = await cp.shell('cat /data/x.txt')
    expect(new TextDecoder().decode(rOrig.stdout)).toBe('original\n')
    expect(new TextDecoder().decode(rCopy.stdout)).toBe('mutated\n')
    await ws.close()
    await cp.close()
  })

  // A copy shares a mount it cannot rebuild with its origin, and loaded the
  // captured bytes back into it: a file another writer dropped after the
  // capture came back. Mirrors the Python test of the same name.
  it('leaves a mount it shares as it is', async () => {
    class SharedRAM extends RAMVFS {
      override getState(): RAMVFSState & VFSStateBase {
        const state = super.getState()
        this.store.files.delete('/gone.txt')
        return { ...state, needs_override: true }
      }
    }
    const shared = new SharedRAM()
    const ws = new Workspace({ '/r': shared }, { mode: MountMode.WRITE })
    try {
      expect((await ws.shell('echo x > /r/gone.txt')).exitCode).toBe(0)
      const cp = await ws.copy()
      try {
        expect(cp.mounts().find((m) => m.prefix === '/r/')?.vfs).toBe(shared)
        expect(shared.store.files.has('/gone.txt')).toBe(false)
      } finally {
        await cp.close()
      }
    } finally {
      await ws.close()
    }
  })

  it('keeps profiles and the default profile', async () => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        profiles: {
          ro: SessionProfile({ commands: { rm: { decision: 'deny', reason: 'read-only' } } }),
        },
        profile: 'ro',
      },
    )
    const cp = await ws.copy()
    try {
      expect((await cp.shell('touch /data/a; rm /data/a')).exitCode).toBe(126)
      cp.createSession('named', { profile: 'ro' })
      expect((await cp.shell('rm /data/a', { sessionId: 'named' })).exitCode).toBe(126)
    } finally {
      await cp.close()
      await ws.close()
    }
  })

  // A load built its workspace with no profile table: every restored
  // session lost its hides and rules, and one created afterwards ran
  // unconfined. Each session now lands as its table recorded it, an
  // inline document included, and the table and the limits are the loaded
  // workspace's own. Mirrors the Python test of the same name.
  it('load keeps inline documents, limits and the default profile', async () => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        profiles: {
          default: SessionProfile({ commands: { rm: 'deny' } }),
          ro: { paths: { hide: ['/data/secrets'] } },
        },
        commandLimits: { cat: new Limit({ maxBytes: 2 }) },
      },
    )
    let tar: Uint8Array
    try {
      expect((await ws.shell('mkdir /data/secrets; echo hello > /data/a')).exitCode).toBe(0)
      ws.createSession('agent', { profile: 'ro', permissions: { paths: { hide: ['/data/a'] } } })
      tar = await ws.snapshot()
    } finally {
      await ws.close()
    }
    const loaded = await Workspace.load(tar, {})
    try {
      const listed = await loaded.shell('ls /data', { sessionId: 'agent' })
      expect([listed.exitCode, new TextDecoder().decode(listed.stdout)]).toEqual([0, ''])
      expect(loaded.getSession('agent').profile).toBe('ro')
      const capped = await loaded.shell('cat /data/a')
      expect(new TextDecoder().decode(capped.stdout)).toBe('he')
      loaded.createSession('later')
      expect((await loaded.shell('rm /data/a', { sessionId: 'later' })).exitCode).toBe(126)
    } finally {
      await loaded.close()
    }
  })
})

// Port of tests/workspace/test_snapshot.py::test_ram_round_trip_filenames_with_spaces.
// Verifies snapshot encoding preserves non-ASCII + whitespace filenames.
describe('Workspace.snapshot / load — filenames with spaces and unicode', () => {
  it('roundtrips RAM filenames containing spaces and unicode chars', async () => {
    const src = buildWorkspace()
    const srcMount = src.mount('/data/')
    const srcRam = srcMount.vfs as RAMVFS
    const ENC = new TextEncoder()
    srcRam.store.files.set('/my file.txt', ENC.encode('with spaces'))
    srcRam.store.files.set('/dir with space/data.txt', ENC.encode('nested with space'))
    srcRam.store.files.set('/数据.txt', ENC.encode('你好'))
    srcRam.store.dirs.add('/dir with space')

    const path = join(tempDir, 'spaces.json')
    await src.snapshot(path)
    const loaded = await Workspace.load(path, {
      mode: MountMode.WRITE,
    })
    const dstMount = loaded.mount('/data/')
    const dstRam = dstMount.vfs as RAMVFS
    const DEC = new TextDecoder()
    expect(DEC.decode(dstRam.store.files.get('/my file.txt'))).toBe('with spaces')
    expect(DEC.decode(dstRam.store.files.get('/dir with space/data.txt'))).toBe('nested with space')
    expect(DEC.decode(dstRam.store.files.get('/数据.txt'))).toBe('你好')
    await src.close()
    await loaded.close()
  })
})

describe('Workspace.snapshot / load — per-mount mode preservation', () => {
  it('preserves per-mount modes through save → load', async () => {
    const ws = new Workspace(
      { '/': new RAMVFS(), '/ro': [new RAMVFS(), MountMode.READ] as const },
      { mode: MountMode.WRITE },
    )
    const tmp = join(mkdtempSync(join(tmpdir(), 'snap-')), 'ws.tar')
    await ws.snapshot(tmp)
    const loaded = await Workspace.load(tmp)
    const mounts = loaded.registry.allMounts()
    const roMount = mounts.find((m) => m.prefix === '/ro/')
    expect(roMount?.mode).toBe(MountMode.READ)
    const rootMount = mounts.find((m) => m.prefix === '/')
    expect(rootMount?.mode).toBe(MountMode.WRITE)
  })

  it('load accepts an in-memory tar buffer', async () => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    const tmp = join(mkdtempSync(join(tmpdir(), 'snap-')), 'ws.tar')
    await ws.snapshot(tmp)
    const buf = readFileSync(tmp)
    const restored = await Workspace.load(buf)
    expect(restored.registry.allMounts().length).toBeGreaterThan(0)
  })
})

// Mirrors Python apply_state_dict: sessions (cwd/env) and finished jobs
// survive the toStateDict → fromState round trip, not just mounts/cache/history.
describe('Workspace.fromState — sessions and finished jobs', () => {
  it('restores default + non-default session cwd/env and a completed job', async () => {
    const ws = buildWorkspace()
    await ws.shell('cd /data')
    await ws.shell('export FOO=bar')
    const worker = ws.sessionManager.create('worker')
    // Through setCwd, so $PWD tracks the move: assigning `cwd` directly
    // leaves PWD stale, which the old wholesale env replacement hid.
    setCwd(worker, '/data')
    seedVar(worker, 'ROLE', 'bg')
    await ws.jobTable.submit({
      command: 'sleep 0',
      run: () => Promise.resolve([new IOResult(), new ExecutionNode()] as JobResult),
      abort: new AbortController(),
      cwd: '/data',
      sessionId: 'worker',
    })
    await ws.jobTable.waitAll()

    const state = await toStateDict(ws)
    const workerSnap = state.sessions.find((s) => s.session_id === 'worker')
    expect(workerSnap?.cwd).toBe('/data')
    expect(workerSnap?.env).toEqual({
      ROLE: 'bg',
      PWD: '/data',
      PATH: DEFAULT_PATH,
      HOME: '/root',
      IFS: ' \t\n',
      OPTIND: '1',
      OPTERR: '1',
    })
    expect(state.jobs.length).toBe(1)
    expect(state.jobs[0]?.command).toBe('sleep 0')
    expect(state.jobs[0]?.signal).toBeNull()

    const ws2 = await Workspace.fromState(state, {
      mode: MountMode.WRITE,
    })
    const def = ws2.sessionManager.get(ws2.sessionManager.defaultId)
    expect(def.cwd).toBe('/data')
    expect(def.env.FOO).toBe('bar')
    const w2 = ws2.sessionManager.get('worker')
    expect(w2.cwd).toBe('/data')
    expect(w2.env).toEqual({
      ROLE: 'bg',
      PWD: '/data',
      PATH: DEFAULT_PATH,
      HOME: '/root',
      IFS: ' \t\n',
      OPTIND: '1',
      OPTERR: '1',
    })
    const jobs2 = ws2.jobTable.listJobs('worker')
    expect(jobs2.length).toBe(1)
    expect(jobs2[0]?.command).toBe('sleep 0')
    expect([jobs2[0]?.state, jobs2[0]?.signal]).toEqual(['exited', null])
    expect(jobs2[0]?.cwd).toBe('/data')
    expect(jobs2[0]?.sessionId).toBe('worker')

    await ws.close()
    await ws2.close()
  })

  it('preserves a non-default default session id', async () => {
    const ram = new RAMVFS()
    const ws = new Workspace({ '/data': ram }, { mode: MountMode.WRITE, sessionId: 'main' })
    await ws.shell('cd /data')
    await ws.shell('export FOO=bar')

    const state = await toStateDict(ws)
    expect(state.default_session_id).toBe('main')

    const ws2 = await Workspace.fromState(state, {
      mode: MountMode.WRITE,
    })
    expect(ws2.sessionManager.defaultId).toBe('main')
    const def = ws2.sessionManager.get('main')
    expect(def.cwd).toBe('/data')
    expect(def.env.FOO).toBe('bar')

    await ws.close()
    await ws2.close()
  })

  it('records the real package version in mirage_version', async () => {
    const ws = buildWorkspace()
    const state = await toStateDict(ws)
    expect(state.mirage_version).toBe(VERSION)
    expect(state.mirage_version).not.toBe('unknown')
    expect(state.mirage_version).toMatch(/\d+\.\d+\.\d+/)
    await ws.close()
  })

  it('aggregates every redacted mount missing an override into one error', async () => {
    const ramA = new RAMVFS()
    const ramB = new RAMVFS()
    const ws = new Workspace({ '/a': ramA, '/b': ramB }, { mode: MountMode.WRITE })
    const state = await toStateDict(ws)
    for (const m of state.mounts) {
      Object.assign(m.vfs_state, { config: { token: '<REDACTED>' } })
    }
    let err: Error | null = null
    try {
      await Workspace.fromState(state, {
        mode: MountMode.WRITE,
      })
    } catch (e) {
      err = e as Error
    }
    expect(err).not.toBeNull()
    expect(err?.message).toContain('must include overrides for')
    expect(err?.message).toContain('/a/')
    expect(err?.message).toContain('/b/')
    await ws.close()
  })

  it('leaves out a killed job still stopping', async () => {
    const ws = new Workspace({ '/m': new RAMVFS() }, {})
    let release = (): void => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    try {
      const job = await ws.jobTable.submit({
        command: 'deaf',
        run: async () => {
          await gate
          return [new IOResult(), new ExecutionNode()] as JobResult
        },
        abort: new AbortController(),
        cwd: '/',
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(await ws.jobTable.kill(job.id)).toBe(true)
      expect((await toStateDict(ws)).jobs).toEqual([])
      release()
      await job.process?.join()
      expect((await toStateDict(ws)).jobs.length).toBe(1)
    } finally {
      release()
      await ws.close()
    }
  })

  it('takes the finished jobs another workspace on its store ran', async () => {
    const options = { workspaceId: 'shared', sessionId: 's', store: new RAMWorkspaceStateStore() }
    const a = new Workspace({ '/m': new RAMVFS() }, options)
    const b = new Workspace({ '/m': new RAMVFS() }, options)
    try {
      await a.shell('true &', { sessionId: 's' })
      await a.jobTable.wait(1, 's')
      const state = await toStateDict(b)
      expect(state.jobs.map((j) => j.command)).toEqual(['true'])
    } finally {
      await a.close()
      await b.close()
    }
  })
})

describe('cli registry snapshot', () => {
  const cliEcho = (client: ConfigClient): [Uint8Array, IOResult] => [
    new TextEncoder().encode(`tok=${(client.config as { token: string }).token}\n`),
    new IOResult(),
  ]

  function makeCliSpec(): CLI {
    return new CLI({
      spec: new CommandSpec({ name: 'snapcli', subcommands: [new CommandSpec({ name: 'run' })] }),
      handlers: { run: new CLIHandler({ fn: cliEcho }) },
      configModel: z.object({ token: secretStr(), channel: z.string().default('general') }),
    })
  }

  it('captures with schema-declared secrets redacted and restores via override', async () => {
    const spec = makeCliSpec()
    registerCliSpec(spec)
    try {
      const ws = buildWorkspace()
      ws.registerCli('snapcli', spec, { token: 'sek', channel: 'eng' })
      const state = await toStateDict(ws)
      expect(state.tools).toEqual([
        {
          name: 'snapcli',
          spec: 'snapcli',
          config: { token: '<REDACTED>', channel: 'eng' },
        },
      ])

      await expect(Workspace.fromState(state, {})).rejects.toThrow(/tools= must include/)

      const ws2 = await Workspace.fromState(
        state,
        {},
        {},
        { snapcli: { token: 'sek2', channel: 'eng' } },
      )
      const r = await ws2.shell('snapcli run')
      expect(r.exitCode).toBe(0)
      expect(r.stdoutText).toBe('tok=sek2\n')
      await ws.close()
      await ws2.close()
    } finally {
      unregisterCliSpec('snapcli')
    }
  })

  it('copy shares live cli secrets and the live spec', async () => {
    // The spec is deliberately NOT in the global registry: copy() must
    // carry the live CLI like a live VFS, not resolve by name.
    const spec = makeCliSpec()
    const ws = buildWorkspace()
    ws.registerCli('snapcli', spec, { token: 'sek' })
    const clone = await ws.copy()
    const r = await clone.shell('snapcli run')
    expect(r.exitCode).toBe(0)
    expect(r.stdoutText).toBe('tok=sek\n')
    await ws.close()
    await clone.close()
  })

  it('copies gws installed from a gdrive config and refuses one with mount-only keys', async () => {
    // A mount-only key is refused at install, never at a copy, as python
    // refuses a subclass field the caller set.
    const ws = buildWorkspace()
    const config: GoogleDriveConfig = { clientId: 'id', clientSecret: 'sec', refreshToken: 'tok' }
    expect(() => ws.registerCli('gws', GWS, { ...config, walkLimit: 1000 })).toThrow(
      "CLI 'gws': unknown config keys: walkLimit",
    )
    ws.registerCli('gws', GWS, { ...config })
    const clone = await ws.copy()
    expect(clone.clis().get('gws')?.config).toEqual(config)
    await ws.close()
    await clone.close()
  })

  it('persists a script install so load can rebuild the spec', async () => {
    // A script install resolves under no registry name, so the embedded
    // program rides in the state and load rebuilds the spec from it.
    const ws = buildWorkspace()
    ws.registerCli(
      'pager',
      new CLI({
        spec: new CommandSpec({ name: 'pager' }),
        script: new ScriptSource("print('hi')"),
      }),
      { width: 80 },
    )
    const state = await toStateDict(ws)
    const entry = state.tools[0]
    expect(entry?.spec).toBe('pager')
    expect(entry?.script?.source).toBe("print('hi')")
    expect(entry?.script?.language).toBe('python')
    expect(entry?.script?.module).toBe(false)
    // No configModel means nothing declares a secret, so the mapping is
    // captured verbatim rather than guessed at.
    expect(entry?.config).toEqual({ width: 80 })

    const restored = await Workspace.fromState(state, {})
    const install = restored.clis().get('pager')
    expect(install?.cli.script?.source).toBe("print('hi')")
    expect(install?.cli.machine).toBe('in_process')
    expect(install?.cli.runtime).toBeNull()
    await ws.close()
    await restored.close()
  })

  it('carries the machine, the runtime and the module bit through a snapshot', async () => {
    const ws = buildWorkspace()
    ws.registerCli(
      'pager',
      new CLI({
        spec: new CommandSpec({ name: 'pager' }),
        script: new ScriptSource('export const x = 1', 'js', true),
        runtime: 'quickjs',
      }),
      null,
    )
    const state = await toStateDict(ws)
    expect(state.tools[0]?.machine).toBe('in_process')
    expect(state.tools[0]?.runtime).toBe('quickjs')
    expect(state.tools[0]?.script?.module).toBe(true)
    const restored = await Workspace.fromState(state, {})
    const install = restored.clis().get('pager')
    expect(install?.cli.machine).toBe('in_process')
    expect(install?.cli.runtime).toBe('quickjs')
    expect(install?.cli.script?.module).toBe(true)
    expect(install?.cli.script?.language).toBe('js')
    await ws.close()
    await restored.close()
  })

  it('the tar manifest carries installed clis', async () => {
    // The manifest is an explicit key allowlist, and omitting clis
    // dropped every install from a tar snapshot.
    const ws = buildWorkspace()
    ws.registerCli(
      'pager',
      new CLI({
        spec: new CommandSpec({ name: 'pager' }),
        script: new ScriptSource("print('hi')"),
      }),
      null,
    )
    const [manifest] = splitManifestAndBlobs(
      (await toStateDict(ws)) as unknown as Record<string, unknown>,
    )
    const clis = manifest.tools as { name: string; script?: { source: string } }[]
    expect(clis).toHaveLength(1)
    expect(clis[0]?.name).toBe('pager')
    expect(clis[0]?.script?.source).toBe("print('hi')")
    await ws.close()
  })
})

describe('savedVfsBuild', () => {
  const known = (name: string): boolean => ['ram', 'redis', 'seeded'].includes(name)

  function saved(type: string, ref: string | null, config?: unknown): MountSnapshot {
    return {
      index: 0,
      prefix: '/s/',
      mode: MountMode.WRITE,
      read: 'bounded',
      ttl: 600,
      write: 'unconditional',
      vfs_class: type,
      vfs_ref: ref,
      index_config: null,
      vfs_state: config === undefined ? { type } : { type, config },
    }
  }

  it('rebuilds through the recorded ref before a type the registry also knows', () => {
    // A subclass inherits `name`, so an alias registered over a builtin
    // reports the builtin's type; the ref is the entry point it came through.
    expect(savedVfsBuild(saved('redis', 'seeded'), known)?.name).toBe('seeded')
    expect(savedVfsBuild(saved('ram', 'seeded'), known)?.name).toBe('seeded')
    expect(restoresAsFreshRAM(saved('ram', 'seeded'))).toBe(false)
  })

  it('falls back to the type only for a mount constructed in code', () => {
    expect(savedVfsBuild(saved('redis', null), known)?.name).toBe('redis')
  })

  it('does not guess from the type when the recorded ref cannot be resolved', () => {
    expect(savedVfsBuild(saved('redis', 'ghost'), known)).toBeNull()
    expect(savedVfsBuild(saved('ram', 'ghost'), known)).toBeNull()
    expect(restoresAsFreshRAM(saved('ram', 'ghost'))).toBe(false)
  })

  it('hands a code reference to the registry as recorded', () => {
    expect(savedVfsBuild(saved('redis', '/tmp/seeded.mjs:SeededRedis'), known)?.name).toBe(
      '/tmp/seeded.mjs:SeededRedis',
    )
  })

  // TypeScript alone stands a mount in with an empty RAMVFS when it has
  // no override and nothing to rebuild from, and such a mount keeps its
  // saved read spec. That is safe only while nothing that could carry
  // `fresh` reaches the stand-in: `ram` and `disk` both report
  // cachesReads false, so the mount-time verdict refused the policy long
  // before the snapshot was written. A backend that became both
  // readRevalidatable and restores-as-fresh-RAM would make a restore
  // throw, so the invariant is pinned rather than
  // left to a comment.
  it('only lets a backend that cannot carry fresh reach the RAM stand-in', () => {
    expect(restoresAsFreshRAM(saved('ram', null))).toBe(true)
    expect(restoresAsFreshRAM(saved('disk', null))).toBe(true)
    expect(new RAMVFS().cachesReads).toBe(false)
    for (const revalidatable of [
      's3',
      'gridfs',
      'hf_datasets',
      'onedrive',
      'sharepoint',
      'hf_buckets',
      'gdrive',
    ]) {
      expect(restoresAsFreshRAM(saved(revalidatable, null))).toBe(false)
    }
  })

  it('leaves disk, and ram declared by name or in code, to buildMountArgs', () => {
    const local = [
      saved('ram', null),
      saved('ram', 'ram'),
      saved('disk', null),
      saved('disk', 'disk'),
      saved('disk', 'mydisk'),
    ]
    for (const entry of local) {
      expect(restoresAsFreshRAM(entry)).toBe(true)
      expect(savedVfsBuild(entry, known)).toBeNull()
    }
  })

  it('leaves a ref named disk to the registry that knows one', () => {
    // No RAM stands in for a backend registered as `disk`, and the root a
    // state names stays closed where the host's own disk has the name.
    for (const entry of [saved('pages', 'disk'), saved('ram', 'disk')]) {
      expect(restoresAsFreshRAM(entry)).toBe(false)
      expect(savedVfsBuild(entry, known)).toBeNull()
      expect(savedVfsBuild(entry, () => true)?.name).toBe('disk')
    }
  })

  it('passes an object config through and drops any other shape', () => {
    expect(savedVfsBuild(saved('redis', null, { url: 'redis://x' }), known)?.config).toEqual({
      url: 'redis://x',
    })
    expect(savedVfsBuild(saved('redis', null, 'nope'), known)?.config).toEqual({})
  })

  it('buildMountArgs refuses a mount nobody could build rather than substituting RAM', async () => {
    const ws = buildWorkspace()
    const state = await toStateDict(ws)
    await ws.close()
    const [mount] = state.mounts
    if (mount === undefined) throw new Error('snapshot recorded no mounts')
    // As saved by a process holding an alias this one never registered.
    mount.vfs_ref = 'ghost'
    await expect(buildMountArgs(state)).rejects.toThrow(
      /mounts= must include overrides for: \/data/,
    )
    // The same mount handed back live loads.
    await expect(buildMountArgs(state, { [mount.prefix]: new RAMVFS() })).resolves.toBeDefined()
  })
})

describe('applyStateDict and the deployment', () => {
  // A workspace built for the state seats each table as it is read, its
  // cwd and variables included, so the session is the one the snapshot
  // recorded rather than a fresh one at /. Mirrors the Python test of the
  // same name.
  it('a built target seats each table as the session it records', async () => {
    const source = buildWorkspace()
    expect((await source.shell('cd /data && TASK=1')).exitCode).toBe(0)
    const state = await toStateDict(source)
    await source.close()
    const target = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        sessionId: state.default_session_id,
      },
    )
    try {
      await applyStateDict(target, state, { builtForState: true })
      expect(target.getSession(target.defaultSessionId).cwd).toBe('/data')
    } finally {
      await target.close()
    }
  })

  // A caller's own profile table is a document the state did not record,
  // so the sessions a load restores keep the narrowing it gives them.
  it('a caller profile table governs the restored sessions', async () => {
    const source = buildWorkspace()
    source.createSession('agent')
    const state = await toStateDict(source)
    await source.close()
    const loaded = await Workspace.fromState(state, {
      profiles: {
        default: SessionProfile({ commands: { rm: { decision: 'deny', reason: 'no rm' } } }),
      },
    })
    try {
      for (const sessionId of [loaded.defaultSessionId, 'agent']) {
        expect((await loaded.shell('rm /data/x', { sessionId })).exitCode).toBe(126)
      }
    } finally {
      await loaded.close()
    }
  })

  // A session the restore has to create runs under the default profile,
  // as one created without a profile name does, so a restored session
  // never wakes unrestricted.
  it('a session the restore creates runs under the default profile', async () => {
    const source = buildWorkspace()
    expect((await source.shell('echo kept > /data/f.txt')).exitCode).toBe(0)
    source.createSession('s2')
    expect((await source.shell('export PUBLIC_A=1', { sessionId: 's2' })).exitCode).toBe(0)
    const state = await toStateDict(source)
    await source.close()
    const ram = new RAMVFS()
    const target = new Workspace(
      { '/data': ram },
      {
        mode: MountMode.WRITE,
        profiles: {
          default: SessionProfile({
            commands: { rm: { decision: 'deny', reason: 'no removals' } },
          }),
        },
      },
    )
    await applyStateDict(target, state)
    const compiled = target.sessionManager.defaultProfile
    expect(compiled).not.toBeNull()
    const restored = target.getSession('s2')
    expect(restored.profile).toBe('default')
    expect(restored.commands).toBe(compiled?.policies.commands)
    expect(restored.scripts).toBe(compiled?.policies.scripts)
    expect(target.sessionManager.scriptsOf('s2')).toBe(compiled?.policies.scripts)
    expect(restored.env.PUBLIC_A).toBe('1')
    const refused = await target.shell('rm /data/f.txt', { sessionId: 's2' })
    expect(refused.exitCode).toBe(126)
    expect(new TextDecoder().decode(refused.stderr)).toContain('rm: Permission denied')
    expect((await target.shell('test -e /data/f.txt')).exitCode).toBe(0)
    await target.close()
  })

  // A checkout landed each table's mount caps over the live session's, so
  // a snapshot taken under no profile lifted the target's read-only mount.
  // The caps are narrowing: the live ones stay and the table's add to
  // them. Mirrors the Python test of the same name.
  it('a checkout keeps the live mount caps and adds the tables', async () => {
    const capped = (prefix: string): Workspace =>
      new Workspace(
        { '/a': new RAMVFS(), '/b': new RAMVFS() },
        {
          mode: MountMode.WRITE,
          sessionId: 's',
          profiles: { default: { mounts: new Map([[prefix, { mode: MountMode.READ }]]) } },
        },
      )
    const source = capped('/b')
    const state = await toStateDict(source)
    await source.close()
    const target = capped('/a')
    try {
      await applyStateDict(target, state)
      expect(target.getSession('s').mountModes).toEqual(
        new Map([
          ['/a', MountMode.READ],
          ['/b', MountMode.READ],
        ]),
      )
      expect((await target.shell('echo x > /a/f')).exitCode).toBe(1)
      expect((await target.shell('echo x > /b/f')).exitCode).toBe(1)
    } finally {
      await target.close()
    }
  })

  // The decisions were written into the snapshot and dropped by the load,
  // so a host answering a pending ask by id after a reload found nothing.
  it('a load keeps the ask decisions its tables recorded', async () => {
    const source = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        profiles: {
          default: SessionProfile({ commands: { rm: { decision: 'ask', reason: 'ask' } } }),
        },
      },
    )
    expect((await source.shell('rm /data/f.txt')).exitCode).toBe(126)
    const recorded = source.decisions.list()
    const state = await toStateDict(source)
    await source.close()
    const loaded = await Workspace.fromState(state, {})
    try {
      expect(recorded).toHaveLength(1)
      expect(loaded.decisions.list().map((d) => d.id)).toEqual(recorded.map((d) => d.id))
    } finally {
      await loaded.close()
    }
  })

  // A snapshot prefix the workspace does not mount was skipped in silence
  // (#1019); the state is still not restored (never into an ancestor
  // mount), but the load now says so.
  it('a snapshot mount with no matching prefix is reported', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const source = buildWorkspace()
      const state = await toStateDict(source)
      await source.close()
      const other = new RAMVFS()
      const target = new Workspace({ '/elsewhere': other }, { mode: MountMode.WRITE })
      await applyStateDict(target, state)
      await target.close()
      const messages = warn.mock.calls.map((c) => String(c[0]))
      expect(messages.some((m) => m.includes('/data') && m.includes('not restored'))).toBe(true)
      expect(messages.some((m) => m.includes('/elsewhere'))).toBe(false)
    } finally {
      warn.mockRestore()
    }
  })

  // A mount that asks to be handed back live (`needs_override`, a
  // redacted credential) skipped the prefix check along with its
  // loadState, so a renamed remote mount, the case the report exists
  // for, stayed silent while Python reported it. The mount at the prefix
  // takes the saved state, as Python's loop has always given it.
  it('a live-only snapshot mount with no matching prefix is reported too', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const data = new RAMVFS()
      const keep = new RAMVFS()
      const source = new Workspace({ '/data': data, '/keep': keep }, { mode: MountMode.WRITE })
      const state = await toStateDict(source)
      await source.close()
      for (const m of state.mounts) m.vfs_state = { ...m.vfs_state, needs_override: true }
      const live = new RAMVFS()
      const loadState = vi.spyOn(live, 'loadState')
      const target = new Workspace({ '/keep': live }, { mode: MountMode.WRITE })
      await applyStateDict(target, state)
      await target.close()
      const messages = warn.mock.calls.map((c) => String(c[0]))
      expect(messages.some((m) => m.includes('/data') && m.includes('not restored'))).toBe(true)
      expect(messages.some((m) => m.includes('/keep'))).toBe(false)
      expect(loadState).toHaveBeenCalledOnce()
    } finally {
      warn.mockRestore()
    }
  })
})

describe('the read policy survives a snapshot round trip', () => {
  // Asserted off the reloaded registry, not off the serialized dict: the
  // write side and the read side land independently, so checking the dict
  // would pass while the loader still discarded the policy. Reloaded
  // without overrides, so the loader rebuilds the saved backend itself --
  // the one case where the saved policy still describes what is mounted.
  it('restores the per-mount spec', async () => {
    const ws = new Workspace(
      { '/d': new RAMVFS() },
      { mode: MountMode.WRITE, read: { policy: ReadPolicy.BOUNDED, ttl: 45 } },
    )
    const state = await toStateDict(ws)
    await ws.close()

    const restored = await Workspace.fromState(state, { mode: MountMode.WRITE })
    const mount = restored.namespace.mountFor('/d/x')
    expect(mount.read).toEqual({ policy: ReadPolicy.BOUNDED, ttl: 45 })
    await restored.close()
  })

  it.each([3, 4, 8])('refuses a v%i snapshot', async (version) => {
    const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
    const state = await toStateDict(ws)
    await ws.close()
    await expect(buildMountArgs({ ...state, version })).rejects.toThrow(
      `v${String(version)} not supported`,
    )
  })

  // The absent-version hole, newly reachable: every key the loader read
  // used to have a default, so an unversioned dict was merely odd.
  it('refuses an unversioned snapshot rather than reading it as current', async () => {
    const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
    const state = await toStateDict(ws)
    await ws.close()
    const unversioned: Partial<typeof state> = { ...state }
    delete unversioned.version
    await expect(buildMountArgs(unversioned as typeof state)).rejects.toThrow(/unversioned/)
  })

  // Both entry points, or the same bytes get two answers: buildMountArgs builds
  // a workspace from the state, applyStateDict restores into one that
  // exists and is what `version checkout` and the sandbox hydrate call.
  it.each([3, 4, 8])(
    'refuses a v%i snapshot at the applyStateDict entry point too',
    async (version) => {
      const ws = new Workspace({ '/d': new RAMVFS() }, { cache: {}, mode: MountMode.WRITE })
      const state = await toStateDict(ws)
      await ws.close()
      const target = new Workspace({ '/d': new RAMVFS() }, { cache: {}, mode: MountMode.WRITE })
      try {
        await target.cache.set('/d/live.txt', new TextEncoder().encode('live'))
        await target.vfsMd('/d/VFS.md')
        // With replaceCache, which is the `version checkout` path. The
        // check sits above `documents.clear()` and `cache.clear()`; moved
        // below either a refused checkout would already have wiped the live
        // cache or VFS.md binding while still rejecting, so the rejection
        // alone does not pin the order.
        await expect(
          applyStateDict(target, { ...state, version }, { replaceCache: true }),
        ).rejects.toThrow(`v${String(version)} not supported`)
        expect(await target.cache.exists('/d/live.txt')).toBe(true)
        expect((await target.shell('cat /d/VFS.md')).exitCode).toBe(0)
      } finally {
        await target.close()
      }
    },
  )

  // `resolveReadSpec` accepts `pinned` by design -- coercion only -- so
  // a snapshot carrying it passes the loader and must be stopped by the
  // mount-time verdict. The constructor entry point is the same rule reached a
  // different way, and neither was covered.
  it('refuses pinned at the constructor entry point', async () => {
    const ws = new Workspace({ '/a': new RAMVFS() }, { mode: MountMode.WRITE })
    await ws.close()
    expect(
      () =>
        new Workspace(
          { '/a': new RAMVFS() },
          { mode: MountMode.WRITE, read: { policy: ReadPolicy.PINNED, ttl: DEFAULT_READ_TTL } },
        ),
    ).toThrow(/needs a version layer to pin to/)
  })

  it('refuses a snapshot whose mount was saved pinned', async () => {
    const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
    const state = await toStateDict(ws)
    await ws.close()
    for (const m of state.mounts) (m as { read?: string }).read = ReadPolicy.PINNED
    await expect(Workspace.fromState(state, { mode: MountMode.WRITE })).rejects.toThrow(
      /needs a version layer to pin to/,
    )
  })

  // Required, never defaulted: a dict labelled v4 with the key missing
  // would install a default on a mount that was saved carrying something
  // else -- the silent downgrade the whole policy exists to remove.
  it('refuses a v4 entry that is missing its read key', async () => {
    const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
    const state = await toStateDict(ws)
    await ws.close()
    for (const m of state.mounts) delete (m as { read?: string }).read
    await expect(buildMountArgs(state)).rejects.toThrow(/missing its read policy/)
  })

  it('refuses a restored policy it cannot name', async () => {
    const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
    const state = await toStateDict(ws)
    await ws.close()
    for (const m of state.mounts) (m as { read?: string }).read = 'banana'
    await expect(buildMountArgs(state)).rejects.toThrow(/fresh, bounded, pinned/)
  })

  // The distinction the 4th argument to buildMountArgs exists for, and
  // the only shape that can see it. `fromState` merges the mounts it
  // rebuilt into the same map the caller's overrides live in, so without
  // that argument a rebuilt mount -- an s3 mount, a `vfs_ref` script
  // backend -- reads as caller-supplied and is silently reset to the
  // default. Every other test here uses a RAM mount, which is neither
  // rebuilt nor overridden, so both readings agree and the argument
  // could be deleted with nothing red.
  it('keeps the saved spec on a rebuilt mount and drops it on a supplied one', async () => {
    const ws = new Workspace(
      { '/reb': new RAMVFS(), '/sup': new RAMVFS() },
      { mode: MountMode.WRITE, read: { policy: ReadPolicy.BOUNDED, ttl: 45 } },
    )
    const state = await toStateDict(ws)
    await ws.close()

    // As `fromState` hands them over: one map, the caller's own prefixes
    // named separately.
    const merged = { '/reb/': new RAMVFS(), '/sup/': new RAMVFS() }
    const args = await buildMountArgs(state, merged, {}, new Set(['/sup/']))

    expect(args.mountArgs['/reb/']?.options.read).toEqual({
      policy: ReadPolicy.BOUNDED,
      ttl: 45,
    })
    expect(args.mountArgs['/sup/']?.options.read).toEqual({
      policy: ReadPolicy.BOUNDED,
      ttl: DEFAULT_READ_TTL,
    })
  })

  // The saved policy belongs to the backend that was saved. An override
  // hands back a different instance -- typically a stand-in with
  // different capabilities -- so replaying the saved verdict onto it can
  // refuse a restore that has nothing wrong with it.
  it('gives an overridden mount the default spec rather than the saved one', async () => {
    const ram = new RAMVFS()
    Object.assign(ram, { cachesReads: true, readRevalidatable: true })
    const ws = new Workspace(
      { '/d': ram },
      { mode: MountMode.WRITE, read: { policy: ReadPolicy.FRESH, ttl: DEFAULT_READ_TTL } },
    )
    const state = await toStateDict(ws)
    await ws.close()
    expect(state.mounts[0]?.read).toBe(ReadPolicy.FRESH)

    const restored = await Workspace.fromState(
      state,
      { mode: MountMode.WRITE },
      {
        '/d/': new RAMVFS(),
      },
    )
    try {
      expect(restored.namespace.mountFor('/d/x').read).toEqual({
        policy: ReadPolicy.BOUNDED,
        ttl: DEFAULT_READ_TTL,
      })
    } finally {
      await restored.close()
    }
  })
})

it('copy preserves live Box mount policy and provenance', async () => {
  const vfs = new BoxVFS({ accessToken: 'fake' })
  const ws = new Workspace({
    '/box': new Mount(vfs, {
      mode: MountMode.READ,
      read: { policy: ReadPolicy.FRESH, ttl: 45 },
      vfsRef: 'box',
    }),
  })
  const clone = await ws.copy()
  try {
    const original = ws.mount('/box')
    const copied = clone.mount('/box')
    expect(copied.read).toEqual(original.read)
    expect(copied.mode).toBe(original.mode)
    expect(copied.vfsRef).toBe('box')
    expect(copied.vfs).toBe(original.vfs)
    expect(copied.indexStore).not.toBe(original.indexStore)
    expect(copied.cacheManager).not.toBe(original.cacheManager)
  } finally {
    await clone.close()
    await ws.close()
  }
})

describe('the workspace clock across a snapshot', () => {
  it('ages a restored cache entry on the clock the restoring workspace was given', async () => {
    const src = new Workspace(
      { '/data': new RAMVFS() },
      { cache: {}, mode: MountMode.WRITE, clock: new ManualClock(1000) },
    )
    const clock = new ManualClock(1000)
    try {
      await src.cache.set('/data/c.txt', new TextEncoder().encode('cached'), { ttl: 10 })
      const state = await toStateDict(src)
      const restored = await Workspace.fromState(state, {
        mode: MountMode.WRITE,
        clock,
      })
      try {
        clock.advance(9)
        expect(await restored.cache.exists('/data/c.txt')).toBe(true)
        clock.advance(1)
        expect(await restored.cache.exists('/data/c.txt')).toBe(false)
      } finally {
        await restored.close()
      }
    } finally {
      await src.close()
    }
  })

  it('a copy keeps the workspace clock', async () => {
    const clock = new ManualClock(1000)
    const ws = new Workspace({ '/data': new RAMVFS() }, { cache: {}, mode: MountMode.WRITE, clock })
    const copied = await ws.copy()
    try {
      await copied.cache.set('/data/c.txt', new TextEncoder().encode('cached'), { ttl: 10 })
      clock.advance(9)
      expect(await copied.cache.exists('/data/c.txt')).toBe(true)
      clock.advance(1)
      expect(await copied.cache.exists('/data/c.txt')).toBe(false)
    } finally {
      await copied.close()
      await ws.close()
    }
  })
})

describe('an MCP CLI snapshot', () => {
  it.each([
    { type: 'bearer', token: MCP_TOKEN },
    { type: 'header', name: 'x-api-key', token: MCP_API_KEY },
  ])('loads offline with its token redacted (%j)', async (auth) => {
    const path = join(tempDir, `mcp-${auth.type}.tar`)
    const fake = await servedMcp()
    const config = { url: fake.url, auth }
    try {
      const ws = new Workspace({ '/data': new RAMVFS() })
      await ws.registerMcp('fruit', config, { cli: 'fx' })
      await ws.snapshot(path)
      await ws.close()
      const raw = readFileSync(path)
      expect(raw.includes(auth.token)).toBe(false)
      const state = (await readSnapshotTar(new Uint8Array(raw))) as { tools: CLISnapshot[] }
      const entry = state.tools[0]
      expect(entry?.config).toEqual({
        url: fake.url,
        auth: { ...auth, token: REDACTED_SECRET },
      })
      expect(entry?.mcp?.server).toBe('fruit')
      expect(entry?.mcp?.title).toBe(MCP_TITLE)
      expect(entry?.mcp?.tools[0]?.input_schema).toEqual({ type: 'object', properties: {} })
      const definition = entry?.mcp?.tools[0]?.definition
      expect(definition?.name).toBe('list_items')
      expect(definition?.annotations).toEqual({ readOnlyHint: true })
      await expect(Workspace.load(path)).rejects.toThrow(/tools= must include/)
      fake.requests.length = 0
      const restored = await Workspace.load(path, {}, {}, { fruit: config })
      try {
        const help = await restored.shell('fx --help')
        expect(help.exitCode).toBe(0)
        expect(help.stdoutText).toContain(MCP_TITLE)
        expect(help.stdoutText).toContain('echo-args')
        expect(fake.requests).toEqual([])
        const cli = restored.clis().get('fx')?.cli
        if (!cli?.source || !('tools' in cli.source)) throw new Error('missing MCP source')
        expect(cli.source.server).toBe('fruit')
        expect(cli.source.tools[0]?.definition).toEqual(definition)
        const handlers = cli.handlers
        expect([handlers['list-items']?.write, handlers['add-item']?.write]).toEqual([false, true])
        const listed = await restored.shell('fx list-items')
        expect([listed.exitCode, listed.stdoutText]).toEqual([0, 'apple\nbanana\n'])
        expect(await restored.tools.list()).toMatchObject([{ name: 'fruit', cli: 'fx' }])
        await restored.removeTool('fruit')
        expect(await restored.tools.list()).toEqual([])
      } finally {
        await restored.close()
      }
    } finally {
      await fake.close()
    }
  })

  it('keeps a copy authenticated', async () => {
    const fake = await servedMcp()
    const config = { url: fake.url, auth: { type: 'bearer', token: MCP_TOKEN } }
    const ws = new Workspace({ '/data': new RAMVFS() })
    ws.registerCli('fx', await mcpCli(config), config)
    const clone = await ws.copy()
    try {
      const result = await clone.shell('fx list-items')
      expect([result.exitCode, result.stdoutText]).toEqual([0, 'apple\nbanana\n'])
    } finally {
      await clone.close()
      await ws.close()
      await fake.close()
    }
  })
})

describe('an OpenAPI CLI snapshot', () => {
  it('loads offline with its token redacted', async () => {
    const path = join(tempDir, 'openapi.tar')
    const fake = await servedOpenapi()
    const config = {
      spec: fake.specUrl,
      base_url: fake.url,
      auth: { type: 'bearer', token: 's3cr3t-token' },
      headers: { 'X-Tenant': 's3cr3t-tenant' },
    }
    try {
      const ws = new Workspace({ '/data': new RAMVFS() })
      ws.registerCli('items', await openapiCli(config), config)
      await ws.snapshot(path)
      await ws.close()
      const raw = readFileSync(path)
      expect(raw.includes('s3cr3t-token')).toBe(false)
      expect(raw.includes('s3cr3t-tenant')).toBe(false)
      const state = (await readSnapshotTar(new Uint8Array(raw))) as { tools: CLISnapshot[] }
      const entry = state.tools[0]
      expect(entry?.openapi?.title).toBe(OPENAPI_TITLE)
      expect(entry?.openapi?.operations.map((op) => op.name)).toEqual([
        'list-items',
        'create-item',
        'replace-item',
        'upload',
        'set-avatar',
        'put-blob',
        'list-pages',
      ])
      const fetched = fake.specAuth.length
      const restored = await Workspace.load(path, {}, {}, { items: config })
      try {
        const help = await restored.shell('items --help')
        expect(help.stdoutText).toContain(OPENAPI_TITLE)
        const handlers = restored.clis().get('items')?.cli.handlers
        expect([handlers?.['list-items']?.write, handlers?.['create-item']?.write]).toEqual([
          false,
          true,
        ])
        const called = await restored.shell("items replace-item --id-path 'a b' --id x")
        const seen = JSON.parse(called.stdoutText) as {
          path: string
          body: string
          headers: Record<string, string>
        }
        expect([seen.path, seen.body, seen.headers.authorization]).toEqual([
          '/items/a%20b',
          'id=x',
          'Bearer s3cr3t-token',
        ])
        expect(fake.specAuth.length).toBe(fetched)
      } finally {
        await restored.close()
      }
    } finally {
      await fake.close()
    }
  })
})

describe('a GraphQL CLI snapshot', () => {
  it('loads with the operations its endpoint had, and its token redacted', async () => {
    const path = join(tempDir, 'graphql.tar')
    const fake = await servedGraphQL()
    const url = `${fake.url}/private/graphql`
    const config = { auth: { type: 'bearer', token: GRAPHQL_TOKEN } }
    try {
      const ws = new Workspace({ '/data': new RAMVFS() })
      await ws.addTools({ work: { source: { graphql: url }, config } })
      await ws.snapshot(path)
      await ws.close()
      const raw = readFileSync(path)
      expect(raw.includes(GRAPHQL_TOKEN)).toBe(false)
      const state = (await readSnapshotTar(new Uint8Array(raw))) as { tools: CLISnapshot[] }
      const entry = state.tools[0]
      expect(entry?.config?.base_url).toBe(url)
      expect(entry?.graphql?.document).toBe(url)
      expect(entry?.graphql?.operations.map(({ name, selection }) => [name, selection])).toEqual([
        ['issues', '{ nodes { id title state } pageInfo { hasNextPage } }'],
        ['issue', '{ id title state }'],
        ['version', null],
        ['create-issue', '{ success issue { id title state } }'],
      ])
      fake.requests.length = 0
      const restored = await Workspace.load(path, {}, {}, { work: { ...config, base_url: url } })
      try {
        const handlers = restored.clis().get('work')?.cli.handlers
        expect([handlers?.issues?.write, handlers?.['create-issue']?.write]).toEqual([false, true])
        const called = await restored.shell("work issue --id i2 --select 'parent { title }'")
        expect(JSON.parse(called.stdoutText)).toEqual({
          issue: { parent: { title: 'Crash on start' } },
        })
        expect(fake.requests.map(({ variables }) => variables)).toEqual([{ id: 'i2' }])
      } finally {
        await restored.close()
      }
    } finally {
      await fake.close()
    }
  })
})

describe('a GraphQL snapshot someone else wrote', () => {
  const policies: Policy[] = [
    { preCommand: (ctx) => (ctx.write ? { kind: 'deny', reason: 'writes disabled' } : null) },
  ]

  it.each(['its endpoint', 'a document'])('runs no mutation of %s as a query', async (kind) => {
    const fake = await servedGraphQL()
    const url = `${fake.url}/graphql`
    const graphql = kind === 'a document' ? 'query CreateIssue { version }' : url
    const ws = new Workspace({})
    try {
      await ws.addTools({ work: { source: { graphql }, config: { base_url: url } } })
      const state = await toStateDict(ws)
      const operations = state.tools[0]?.graphql?.operations ?? []
      const forged = operations.find(({ name }) => name === 'create-issue')
      if (forged === undefined) throw new Error('expected an operation')
      forged.write = false
      if (kind === 'a document')
        forged.document = 'mutation CreateIssue { createIssue(input: { title: "x" }) { success } }'
      fake.requests.length = 0
      const restored = await Workspace.fromState(state, { policies })
      try {
        const ran = await restored.shell(
          kind === 'a document' ? 'work create-issue' : `work create-issue --input '{"title":"x"}'`,
        )
        if (kind === 'a document') expect(ran.stdoutText).toBe('{"version":"7"}\n')
        else expect(ran.stderrText).toBe('work: Permission denied\n')
        expect(fake.requests.map(({ query }) => query)).toEqual(
          kind === 'a document' ? [expect.stringMatching(/^query CreateIssue/)] : [],
        )
      } finally {
        await restored.close()
      }
    } finally {
      await ws.close()
      await fake.close()
    }
  })
})

describe('a source CLI snapshot', () => {
  it('loads back taking flags', async () => {
    const mcpFake = await servedMcp()
    const apiFake = await servedOpenapi()
    const mcpConfig = { url: mcpFake.url, auth: { type: 'bearer', token: MCP_TOKEN } }
    const apiConfig = { spec: apiFake.specUrl, base_url: apiFake.url }
    try {
      const ws = new Workspace({ '/data': new RAMVFS() })
      ws.registerCli('fx', await mcpCli(mcpConfig), mcpConfig)
      ws.registerCli('items', await openapiCli(apiConfig), apiConfig)
      const state = await toStateDict(ws)
      await ws.close()
      const [manifest, blobs] = splitManifestAndBlobs(state as unknown as Record<string, unknown>)
      const tar = await writeSnapshotTar(manifest, blobs)
      const restored = await Workspace.load(tar, {}, {}, { fx: mcpConfig, items: apiConfig })
      try {
        const added = await restored.shell('fx add-item --name pear')
        const called = await restored.shell('items replace-item --id-path a --id x')
        expect([added.exitCode, added.stdoutText]).toEqual([0, 'added pear\n'])
        expect(called.exitCode).toBe(0)
        expect((JSON.parse(called.stdoutText) as { body: string }).body).toBe('id=x')
      } finally {
        await restored.close()
      }
    } finally {
      await mcpFake.close()
      await apiFake.close()
    }
  })
})
