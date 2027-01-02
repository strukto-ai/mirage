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
import { buildToolEntries } from '@struktoai/mirage-core/config'
import { networkRule, runWithNetwork } from '@struktoai/mirage-core/io/network'
import {
  cliSpecFor,
  registerCliSpec,
  unregisterCliSpec,
} from '@struktoai/mirage-core/commands/cli/specs'
import { CLI } from '@struktoai/mirage-core/commands/cli/types'
import { CommandSpec } from '@struktoai/mirage-core/commands/spec/types'
import { Runtime } from '@struktoai/mirage-core/runtime/base'
import { splitMachines } from '@struktoai/mirage-core/runtime/table'
import { PyodideRuntime } from '@struktoai/mirage-core/runtime/python/pyodide/runtime'
import { E2BMachine } from '@struktoai/mirage-core/machine/e2b/handle'
import { ScriptSource } from '@struktoai/mirage-core/runtime/types'
import { MountMode, ReadPolicy, WritePolicy } from '@struktoai/mirage-core/types'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { RAMNamespaceStore } from '@struktoai/mirage-core/workspace/mount/namespace/ram'
import { RAMWorkspaceStateStore } from '@struktoai/mirage-core/workspace/store/ram'
import { RAMExecutionStore } from '@struktoai/mirage-core/execution/ram'
import { normalizeCacheConfig } from '@struktoai/mirage-core/cache/file/config'
import {
  normalizeIndexConfig,
  type RedisIndexConfig,
} from '@struktoai/mirage-core/cache/index/config'
import { buildFileCache } from '@struktoai/mirage-core/workspace/workspace/cache'
import { commandTree } from '@struktoai/mirage-core/policy/profile'
import { DaytonaMachine } from './machine/daytona/handle.ts'
import './machine/docker/handle.ts'
import { SandlockRuntime } from './runtime/sandlock/runtime.ts'
import { SSHMachine } from './machine/ssh/handle.ts'
import { DiskNamespaceStore } from './workspace/mount/namespace/disk.ts'
import { RedisNamespaceStore } from './workspace/mount/namespace/redis.ts'
import { DiskWorkspaceStateStore } from './workspace/store/disk.ts'
import { RedisWorkspaceStateStore } from './workspace/store/redis.ts'
import { RedisConsoleStore } from './shell/console/redis/index.ts'
import { RedisExecutionStore } from './execution/redis.ts'
import { Workspace } from './workspace.ts'
import { DiskVFS } from './vfs/disk/disk.ts'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  HOST,
  absolutizeScripts,
  checkWorkspaceConfigFile,
  interpolateEnv,
  loadWorkspaceConfig,
  loadWorkspaceConfigFile,
  configToWorkspaceArgs,
} from './config.ts'
import { dumpYaml } from './utils/yaml.ts'

describe('interpolateEnv', () => {
  it('substitutes ${VAR} from env', () => {
    expect(interpolateEnv('hi ${NAME}', { NAME: 'sam' })).toBe('hi sam')
  })

  it('walks nested dicts and lists', () => {
    const out = interpolateEnv({ a: ['${X}', { b: '${X}' }] }, { X: '1' })
    expect(out).toEqual({ a: ['1', { b: '1' }] })
  })

  it('throws listing all missing vars', () => {
    expect(() => interpolateEnv('${A} ${B}', {})).toThrow(/missing.*A.*B/)
  })
})

describe('absolutizeScripts', () => {
  // The CLI applies this to a `load`/`clone` override on its own, since an
  // override is read without validation; a relative code ref there has to
  // mean "next to the file" exactly as it does at create time.
  it('rebases relative VFS and cli refs onto the config dir, not dotpaths', () => {
    const raw: Record<string, unknown> = {
      mounts: {
        '/wiki': { vfs: './backends/wiki.mjs:WikiVFS' },
        '/pkg': { vfs: 'my-pkg/backends:WikiVFS' },
        '/ram': { vfs: 'ram' },
      },
      tools: {
        tally: { source: { cli: '../tools/tally.mjs:TALLY' }, machine: 'in_process' },
        local: { source: { openapi: './specs/api.yaml' } },
        pinned: { source: { openapi: '/etc/api.yaml' } },
        remote: { source: { openapi: 'https://api.example.com/openapi.json' } },
      },
    }
    absolutizeScripts(raw, '/srv/deploy')
    const mounts = raw.mounts as Record<string, { vfs: string }>
    const tools = raw.tools as Record<string, { source: { cli?: string; openapi?: string } }>
    expect(mounts['/wiki']?.vfs).toBe('/srv/deploy/backends/wiki.mjs:WikiVFS')
    expect(mounts['/pkg']?.vfs).toBe('my-pkg/backends:WikiVFS')
    expect(mounts['/ram']?.vfs).toBe('ram')
    expect(tools.tally?.source.cli).toBe('/srv/tools/tally.mjs:TALLY')
    expect(['local', 'pinned', 'remote'].map((name) => tools[name]?.source.openapi)).toEqual([
      '/srv/deploy/specs/api.yaml',
      '/etc/api.yaml',
      'https://api.example.com/openapi.json',
    ])
  })

  it("rebases a machine's runtime that is a code ref, not a registered name", () => {
    const raw: Record<string, unknown> = {
      machines: {
        a: { provider: 'in_process', runtime: './box.mjs:EchoBox', captures: ['nvidia-smi'] },
        b: { provider: 'in_process', runtime: 'quickjs' },
        c: { provider: 'in_process', runtime: '../box.mjs:EchoBox' },
        d: { provider: 'in_process', runtime: 'my-runtimes:EchoBox' },
      },
    }
    absolutizeScripts(raw, '/srv/deploy')
    const machines = raw.machines as Record<string, { runtime: string }>
    expect(machines.a?.runtime).toBe('/srv/deploy/box.mjs:EchoBox')
    expect(machines.b?.runtime).toBe('quickjs')
    expect(machines.c?.runtime).toBe('/srv/box.mjs:EchoBox')
    expect(machines.d?.runtime).toBe('my-runtimes:EchoBox')
  })
})

describe('loadWorkspaceConfig', () => {
  it('parses YAML and validates required fields', () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram', mode: 'write' } },
    })
    expect(cfg.mounts['/']?.vfs).toBe('ram')
  })

  it('rejects configs missing mounts', () => {
    expect(() => loadWorkspaceConfig({})).toThrow(/mounts/)
  })

  it('keeps the interpolated mount sync input on the wire and normalizes it when loading', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-mount-sync-'))
    try {
      const file = join(dir, 'workspace.yaml')
      writeFileSync(
        file,
        'mounts:\n  /work: {vfs: sql, config: {path: work.db}, sync: "${SYNC_MODE}"}\n',
      )
      const wire = checkWorkspaceConfigFile(file, { SYNC_MODE: 'never' })
      expect(wire.mounts).toEqual({
        '/work': { vfs: 'sql', config: { path: 'work.db' }, sync: 'never' },
      })
      const cfg = loadWorkspaceConfigFile(file, { SYNC_MODE: 'never' })
      expect(cfg.mounts['/work']?.sync).toEqual({ mode: 'never', exclude: [], include: [] })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

const PROTECTED = {
  decision: 'deny',
  reason: 'production data is protected',
  paths: ['/repo/prod/*'],
}

describe('configToWorkspaceArgs', () => {
  it('keeps a machine built from its entry through a copy', async () => {
    const args = await configToWorkspaceArgs(
      loadWorkspaceConfig({
        mounts: { '/': { vfs: 'ram', mode: 'exec' } },
        mode: 'exec',
        machines: { py: { provider: 'in_process', runtime: 'monty' } },
      }),
    )
    const ws = new Workspace(args.mounts, args.options)
    const copied = await ws.copy()
    try {
      const io = await copied.shell("python3 -c 'print(6 * 7)'")
      expect([io.exitCode, new TextDecoder().decode(io.stdout)]).toEqual([0, '42\n'])
    } finally {
      await Promise.all([ws.close(), copied.close()])
    }
  })

  it('builds mounts + mode for Workspace constructor', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram', mode: 'write' } },
      mode: 'write',
    })
    const args = await configToWorkspaceArgs(cfg)
    expect(args.mounts['/']).toBeDefined()
    expect(args.options.mode).toBe('write')
  })

  it('builds a RAM mount with the capacity its config names', async () => {
    const args = await configToWorkspaceArgs(
      loadWorkspaceConfig({
        mounts: { '/d': { vfs: 'ram', config: { capacity: '100MB' } }, '/e': { vfs: 'ram' } },
      }),
    )
    const capped = args.mounts['/d']?.vfs
    const bare = args.mounts['/e']?.vfs
    expect(capped instanceof RAMVFS ? capped.usage?.limit : undefined).toBe(100 * 2 ** 20)
    expect(bare instanceof RAMVFS ? bare.usage : undefined).toBeNull()
  })

  it('builds a disk mount with the capacity its config names', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mirage-cap-'))
    try {
      const args = await configToWorkspaceArgs(
        loadWorkspaceConfig({
          mounts: { '/d': { vfs: 'disk', config: { root, capacity: '1K' } } },
        }),
      )
      const vfs = args.mounts['/d']?.vfs
      expect(vfs instanceof DiskVFS ? vfs.usage?.limit : undefined).toBe(1024)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses a RAM capacity that is not a size', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/d': { vfs: 'ram', config: { capacity: '5T' } } },
    })
    await expect(configToWorkspaceArgs(cfg)).rejects.toThrow(/capacity must be a size like 100MB/)
  })

  it('lower-cases mount mode and rejects invalid values', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram', mode: 'WRITE' } },
    })
    const args = await configToWorkspaceArgs(cfg)
    expect(args.options.mode).toBe('write')

    const bad = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      mode: 'writ',
    })
    await expect(configToWorkspaceArgs(bad)).rejects.toThrow(/invalid mount mode/)
  })

  it.each([undefined, ['@external']])(
    'loads the external capture default from YAML: %j',
    async (captures) => {
      const dir = mkdtempSync(join(tmpdir(), 'mirage-captures-'))
      try {
        const filename = join(dir, 'workspace.yaml')
        writeFileSync(
          filename,
          'mounts:\n  /:\n    vfs: ram\nmachines:\n  box:\n    provider: host\n    sandbox: {}\n' +
            (captures === undefined ? '' : '    captures: ["@external"]\n'),
        )
        const cfg = loadWorkspaceConfigFile(filename)
        const args = await configToWorkspaceArgs(cfg)
        const box = machinesOf(args).box
        expect(box).toBeInstanceOf(SandlockRuntime)
        expect((box as { captures: readonly string[] }).captures).toEqual(['@external'])
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  it('builds the machines in the order they are listed', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      machines: {
        py: { provider: 'in_process', runtime: 'pyodide', home: 'https://assets.example.com/' },
        js: { provider: 'in_process', runtime: 'quickjs' },
      },
    })
    const args = await configToWorkspaceArgs(cfg)
    const machines = machinesOf(args)
    expect(Object.keys(machines)).toEqual(['py', 'js'])
    expect(machines.py).toBeInstanceOf(PyodideRuntime)
    expect((machines.js as Runtime).name).toBe('js')
  })

  it("camelizes the snake_case keys of a machine's runtime config", async () => {
    // Yaml carries Python-shaped keys; the TS runtime config classes
    // are camelCase, so the loader must translate the entry's keys
    // (values, like an env map, pass through untouched).
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      machines: {
        py: {
          provider: 'in_process',
          runtime: 'pyodide',
          auto_load_from_imports: false,
          home: '/assets',
        },
      },
    })
    const args = await configToWorkspaceArgs(cfg)
    expect((machinesOf(args).py as PyodideRuntime).config).toEqual({
      autoLoadFromImports: false,
      home: '/assets',
    })
  })

  it.each([1, 2, Number.MAX_SAFE_INTEGER])(
    'wires a Pyodide concurrency limit of %s from YAML',
    async (limit) => {
      const dir = mkdtempSync(join(tmpdir(), 'mirage-pyodide-concurrency-'))
      try {
        const filename = join(dir, 'workspace.yaml')
        writeFileSync(
          filename,
          'mounts:\n  /data:\n    vfs: ram\nmachines:\n  py:\n    provider: in_process\n' +
            `    runtime: pyodide\n    max_concurrency: ${String(limit)}\n`,
        )
        const args = await configToWorkspaceArgs(loadWorkspaceConfigFile(filename))
        const runtime = machinesOf(args).py
        expect(runtime).toBeInstanceOf(PyodideRuntime)
        expect((runtime as PyodideRuntime).config).toEqual({ maxConcurrency: limit })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  it('wires the Pyodide lock file and package base from snake_case YAML', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/data': { vfs: 'ram' } },
      machines: {
        py: {
          provider: 'in_process',
          runtime: 'pyodide',
          lock_file_url: '/opt/py/pyodide-lock.json',
          package_base_url: '/opt/py/',
        },
      },
    })
    const args = await configToWorkspaceArgs(cfg)
    expect((machinesOf(args).py as PyodideRuntime).config).toEqual({
      lockFileUrl: '/opt/py/pyodide-lock.json',
      packageBaseUrl: '/opt/py/',
    })
  })

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '2', true, null])(
    'rejects an invalid Pyodide concurrency limit: %j',
    async (limit) => {
      const cfg = loadWorkspaceConfig({
        mounts: { '/data': { vfs: 'ram' } },
        machines: { py: { provider: 'in_process', runtime: 'pyodide', max_concurrency: limit } },
      })
      await expect(configToWorkspaceArgs(cfg)).rejects.toThrow(
        'pyodide config: maxConcurrency must be a positive safe integer',
      )
    },
  )

  it('rejects a key the runtime of a machine does not take', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      machines: { py: { provider: 'in_process', runtime: 'pyodide', homee: '/assets' } },
    })
    await expect(configToWorkspaceArgs(cfg)).rejects.toThrow(/unknown runtime config key 'homee'/)
  })

  it('rejects an unknown runtime on a machine', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      machines: { py: { provider: 'in_process', runtime: 'nosuchruntime' } },
    })
    await expect(configToWorkspaceArgs(cfg)).rejects.toThrow(/unknown runtime/)
  })

  it("hints that 'wasi' is Python-only", async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      machines: { py: { provider: 'in_process', runtime: 'wasi' } },
    })
    await expect(configToWorkspaceArgs(cfg)).rejects.toThrow(/Python-only/)
  })

  it('refuses a workspace entry and an in_process entry with no runtime', async () => {
    const mounts = { '/': { vfs: 'ram' } }
    await expect(
      configToWorkspaceArgs(
        loadWorkspaceConfig({ mounts, machines: { workspace: { provider: 'in_process' } } }),
      ),
    ).rejects.toThrow(/reserved for the workspace/)
    await expect(
      configToWorkspaceArgs(
        loadWorkspaceConfig({ mounts, machines: { py: { provider: 'in_process' } } }),
      ),
    ).rejects.toThrow(/names its runtime/)
  })

  it('resolves script paths against the config file dir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-cfg-'))
    writeFileSync(join(dir, 'route.py'), "print('{}')")
    writeFileSync(
      join(dir, 'ws.yaml'),
      'mounts:\n  /data:\n    vfs: ram\nroute_policy: {script: route.py, runtime: monty}\n',
    )
    const cfg = loadWorkspaceConfigFile(join(dir, 'ws.yaml'))
    const args = await configToWorkspaceArgs(cfg)
    expect(args.options.routePolicy).toEqual({
      script: new ScriptSource("print('{}')"),
      runtime: 'monty',
    })
    rmSync(dir, { recursive: true, force: true })
  })

  it('takes max_memory as a size or a count of bytes', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      machines: { monty: { provider: 'in_process', runtime: 'monty', max_memory: 1048576 } },
    })
    const args = await configToWorkspaceArgs(cfg)
    const monty = machinesOf(args).monty as { config: { maxMemory?: unknown } }
    expect(monty.config.maxMemory).toBe(1048576)
    const bad = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      machines: { monty: { provider: 'in_process', runtime: 'monty', max_memory: 'lots' } },
    })
    await expect(configToWorkspaceArgs(bad)).rejects.toThrow(/max_memory must be a size/)
  })

  const e2bConfig = (apiKey: unknown, extra: Record<string, unknown> = {}, provider = 'e2b') =>
    loadWorkspaceConfig({
      mounts: { '/data': { vfs: 'ram' } },
      machines: { box: { provider, sandbox_id: 'sbx-1', api_key: apiKey } },
      ...extra,
    })

  it.each([
    ['e2b', E2BMachine],
    ['daytona', DaytonaMachine],
  ])('reads a pointer in a %s credential', async (provider, cls) => {
    vi.stubEnv('E2B_TEST_KEY', 'key_from_env')
    try {
      const args = await configToWorkspaceArgs(
        e2bConfig({ from: 'env', key: 'E2B_TEST_KEY' }, {}, provider),
      )
      const box = machinesOf(args).box
      expect(box).toBeInstanceOf(cls)
      expect((box as E2BMachine | DaytonaMachine).config).toMatchObject({
        apiKey: 'key_from_env',
        sandboxId: 'sbx-1',
      })
      expect((box as E2BMachine | DaytonaMachine).config.captures).toBeUndefined()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('builds the source a machine pointer names', async () => {
    // Only the machine names the instance, so it is built for it alone.
    const dir = mkdtempSync(join(tmpdir(), 'mirage-runtime-secret-'))
    try {
      writeFileSync(join(dir, '.env'), 'E2B_API_KEY=e2b_from_dotenv\n')
      const args = await configToWorkspaceArgs(
        e2bConfig(
          { from: 'team', ref: join(dir, '.env'), key: 'E2B_API_KEY' },
          { secrets: { team: { source: 'dotenv', config: { path: 'unused' } } } },
        ),
      )
      const e2b = machinesOf(args).box as E2BMachine
      expect(e2b.config.apiKey).toBe('e2b_from_dotenv')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reads a pointer in the ssh machine's private key", async () => {
    vi.stubEnv('SSH_TEST_KEY', 'key-from-env')
    try {
      const args = await configToWorkspaceArgs(
        loadWorkspaceConfig({
          mounts: { '/data': { vfs: 'ram' } },
          machines: {
            gpu: {
              provider: 'ssh',
              host: 'box',
              private_key: { from: 'env', key: 'SSH_TEST_KEY' },
            },
          },
        }),
      )
      const ssh = machinesOf(args).gpu as SSHMachine
      expect(ssh).toBeInstanceOf(SSHMachine)
      expect(String(ssh.machine)).toBe('ssh:gpu')
      expect(ssh.config.privateKey).toBe('key-from-env')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  const e2bMountType = (mountType: unknown) =>
    loadWorkspaceConfig({
      mounts: { '/data': { vfs: 'ram' } },
      machines: { box: { provider: 'e2b', sandbox_id: 'sbx-1', mount_type: mountType } },
    })

  it('never quotes a value a machine refusal read from a secret', async () => {
    vi.stubEnv('E2B_TEST_MOUNT', 'sekret-mount')
    try {
      const refused = await configToWorkspaceArgs(
        e2bMountType({ from: 'env', key: 'E2B_TEST_MOUNT' }),
      ).catch((err: unknown) => err)
      expect(refused).toBeInstanceOf(Error)
      const { message, cause } = refused as Error
      expect(message).toMatch(/mountType must be one of/)
      expect(message).not.toContain('sekret')
      expect(message).toContain('***')
      expect(cause).toBeUndefined()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('still quotes a literal a machine refuses', async () => {
    await expect(configToWorkspaceArgs(e2bMountType('sshh'))).rejects.toThrow(/not "sshh"/)
  })

  it('names the machine when its pointer misses the field', async () => {
    vi.stubEnv('E2B_TEST_KEY', undefined)
    try {
      await expect(
        configToWorkspaceArgs(e2bConfig({ from: 'env', key: 'E2B_TEST_KEY' })),
      ).rejects.toThrow(/machines\.box\.apiKey/)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it.each([
    [{}, undefined],
    [{ max_memory: '8MB' }, '8MB'],
    [{ max_memory: null }, null],
  ])('passes the workspace max_memory %o on', async (block, expected) => {
    const cfg = loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram' } }, ...block })
    const args = await configToWorkspaceArgs(cfg)
    expect(args.options.maxMemory).toBe(expected)
  })

  it('refuses a workspace max_memory that is not a size', () => {
    expect(() =>
      loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram' } }, max_memory: 'lots' }),
    ).toThrow(/max_memory must be a size/)
  })

  it.each([
    [{}, undefined],
    [{ network: false }, false],
    [
      { network: { allowed_domains: ['*.github.com', '10.0.0.0/8'], denied_domains: ['*:22'] } },
      { allowed_domains: ['*.github.com', '10.0.0.0/8'], denied_domains: ['*:22'] },
    ],
  ])('passes the workspace network %o on', async (block, expected) => {
    const cfg = loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram' } }, ...block })
    const args = await configToWorkspaceArgs(cfg)
    expect(args.options.network).toEqual(expected)
  })

  it.each([
    ['off', /network is true, false or/],
    [{ deny: ['10.0.0.0/8'] }, /network is true, false or/],
    [{ allow: ['10.0.0.0/8'] }, /network is true, false or/],
    [{}, /network is true, false or/],
    [{ allowed_domains: ['10.0.0.0/33'] }, /is not an address, a range/],
    [{ denied_domains: ['example.com:0'] }, /is not an address, a range/],
  ])('refuses the workspace network %o', (network, message) => {
    expect(() => loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram' } }, network })).toThrow(message)
  })

  it('passes the workspace system_time on', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      system_time: '2026-03-02T09:00:00Z',
    })
    const args = await configToWorkspaceArgs(cfg)
    expect(args.options.systemTime).toBe('2026-03-02T09:00:00Z')
  })

  it.each(['2026-03-02', 20260302])('refuses the workspace system_time %o', (systemTime) => {
    expect(() =>
      loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram' } }, system_time: systemTime }),
    ).toThrow(/system_time/)
  })

  it('refuses a script on a machine', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      machines: { js: { provider: 'in_process', runtime: 'quickjs', script: 'entry.py' } },
    })
    await expect(configToWorkspaceArgs(cfg)).rejects.toThrow(/unknown runtime config key 'script'/)
  })

  it('refuses a route_policy that is not a program block', () => {
    expect(() =>
      loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram' } }, route_policy: 'route.py' }),
    ).toThrow(/route_policy must be a mapping/)
    expect(() =>
      loadWorkspaceConfig({
        mounts: { '/': { vfs: 'ram' } },
        route_policy: { script: 'r.py', runtime: null },
      }),
    ).toThrow(/route_policy.runtime must be a mapping/)
  })

  // The camelCase spelling of a snake_case config key is a key Python
  // rejects, so accepting it here would make the same YAML load in one
  // language and fail in the other. See the snake_case twins below.
  it('refuses the camelCase spelling of a config key', () => {
    for (const block of [
      { index: { type: 'redis', keyPrefix: 'x:' } },
      { cache: { type: 'redis', keyPrefix: 'c:' } },
      { cache: { type: 'ram', maxDrainBytes: 8 } },
    ]) {
      expect(() => loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram' } }, ...block })).toThrow(
        /unknown (cache|index)/,
      )
    }
  })

  it('builds a redis state store from a store block (snake_case key_prefix)', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      store: { type: 'redis', url: 'redis://localhost:6379/4', key_prefix: 'test_store:' },
    })
    const args = await configToWorkspaceArgs(cfg)
    expect(args.options.store).toBeInstanceOf(RedisWorkspaceStateStore)
    expect(args.options.store?.namespace('ws1')).toBeInstanceOf(RedisNamespaceStore)
    // A store built here has no other owner, so the workspace must be
    // told to close it — without this the redis client is never quit.
    expect(args.options.ownsStore).toBe(true)
  })

  it('hands the workspace a store it will actually close', async () => {
    // The store built here has no other owner, so a workspace that
    // treats it as borrowed leaks it — for redis or s3 that is a client
    // that is never quit, once per workspace the daemon creates.
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      store: { type: 'ram' },
    })
    const args = await configToWorkspaceArgs(cfg)
    const store = args.options.store
    if (store === undefined) throw new Error('the store block built no store')
    let closed = 0
    store.close = () => {
      closed++
      return Promise.resolve()
    }
    const ws = new Workspace({}, args.options)
    await ws.close()
    expect(closed).toBe(1)
  })

  it('builds a ram state store from a store block', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      store: { type: 'ram' },
    })
    const args = await configToWorkspaceArgs(cfg)
    expect(args.options.store).toBeInstanceOf(RAMWorkspaceStateStore)
    expect(args.options.store?.namespace('ws1')).toBeInstanceOf(RAMNamespaceStore)
  })

  it('builds a disk state store from a store block', async () => {
    // `store: {type: disk}` used to build a RAM store here while Python
    // built a disk one, so state a user believed was persisted was not.
    const dir = mkdtempSync(join(tmpdir(), 'mirage-store-'))
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      store: { type: 'disk', root: dir },
    })
    const args = await configToWorkspaceArgs(cfg)
    expect(args.options.store).toBeInstanceOf(DiskWorkspaceStateStore)
    expect(args.options.store?.namespace('ws1')).toBeInstanceOf(DiskNamespaceStore)
    rmSync(dir, { recursive: true, force: true })
  })

  it('takes an s3 group as the workspace override, credentials intact', async () => {
    // An s3 group IS an S3Config, whose snake_case keys do not camelize
    // into the TS field names (`aws_access_key_id` is `accessKeyId`, not
    // `awsAccessKeyId`), so a plain camelize would silently drop the
    // credentials and endpoint and authenticate against the wrong thing.
    const raw = {
      mounts: { '/': { vfs: 'ram' } },
      store: {
        type: 'ram',
        sessions: {
          type: 's3',
          bucket: 'b',
          region: 'us-east-1',
          aws_access_key_id: 'AKIA',
          aws_secret_access_key: 'secret',
          endpoint_url: 'http://localhost:9000',
          path_style: true,
          timeout: 5,
        },
      },
    }
    const cfg = loadWorkspaceConfig(raw)
    const group = (cfg.store as unknown as { sessions: Record<string, unknown> }).sessions
    expect(group.aws_access_key_id).toBe('AKIA')
    const args = await configToWorkspaceArgs(cfg)
    expect(args.options.store?.namespace('ws1')).toBeInstanceOf(RAMNamespaceStore)
    const s3 = (
      args.options.store as unknown as {
        sessionsOverride: { config: Record<string, unknown> }
      }
    ).sessionsOverride
    expect(s3.config).toMatchObject({
      bucket: 'b',
      region: 'us-east-1',
      accessKeyId: 'AKIA',
      secretAccessKey: 'secret',
      endpoint: 'http://localhost:9000',
      forcePathStyle: true,
      timeout: 5,
      keyPrefix: 'mirage/',
    })
  })

  it('routes a per-group override to its own backend', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mirage-obs-'))
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      store: { type: 'ram', logs: { type: 'disk', root } },
    })
    const args = await configToWorkspaceArgs(cfg)
    expect(args.options.store).toBeInstanceOf(RAMWorkspaceStateStore)
    expect(args.options.store?.namespace('ws1')).toBeInstanceOf(RAMNamespaceStore)
    expect(args.options.store?.observer('ws1').constructor.name).toBe('DiskObserverStore')
    rmSync(root, { recursive: true, force: true })
  })

  it('never keeps history on redis', () => {
    expect(() =>
      loadWorkspaceConfig({
        mounts: { '/': { vfs: 'ram' } },
        store: { type: 'ram', logs: { type: 'redis' } },
      }),
    ).toThrow(/store.logs` cannot be redis/)
  })

  it("keeps a redis store's history on disk under its root", async () => {
    const root = mkdtempSync(join(tmpdir(), 'mirage-obs-'))
    try {
      const cfg = loadWorkspaceConfig({
        mounts: { '/': { vfs: 'ram' } },
        store: { type: 'redis', root },
      })
      const store = (await configToWorkspaceArgs(cfg)).options.store
      await store?.observer('ws1').append('/d/s.jsonl', new TextEncoder().encode('{}\n'))
      const other = (
        await configToWorkspaceArgs(
          loadWorkspaceConfig({
            mounts: { '/': { vfs: 'ram' } },
            store: { type: 'redis', root, key_prefix: 'b:' },
          }),
        )
      ).options.store
      await other?.observer('ws1').append('/d/s.jsonl', new TextEncoder().encode('[]\n'))
      const written = readdirSync(join(root, 'redis'))
        .map((dir) =>
          readFileSync(
            join(root, 'redis', dir, 'workspaces', 'ws1', 'history', 'd', 's.jsonl'),
            'utf8',
          ),
        )
        .sort()
      expect(written).toEqual(['[]\n', '{}\n'])
      await store?.close()
      await other?.close()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('passes workspace_id through (snake_case YAML)', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      workspace_id: 'agent-ws-7',
    })
    const args = await configToWorkspaceArgs(cfg)
    expect(args.options.workspaceId).toBe('agent-ws-7')
  })

  it('parses per-mount command_limits (snake_case YAML) into the VFS tuple', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: {
        '/': {
          vfs: 'ram',
          command_limits: {
            cat: { max_lines: 10, max_bytes: 5, on_exceed: 'error' },
          },
        },
      },
    })
    const args = await configToWorkspaceArgs(cfg)
    const limits = args.mounts['/']?.options.commandLimits
    expect(limits?.cat?.maxLines).toBe(10)
    expect(limits?.cat?.maxBytes).toBe(5)
    expect(limits?.cat?.onExceed).toBe('error')
  })

  it('defaults to no command_limits when omitted', async () => {
    const cfg = loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram' } } })
    const args = await configToWorkspaceArgs(cfg)
    expect(args.mounts['/']?.options.commandLimits).toEqual({})
  })

  it('rejects an invalid on_exceed value at config load', () => {
    expect(() =>
      loadWorkspaceConfig({
        mounts: { '/': { vfs: 'ram', command_limits: { cat: { on_exceed: 'boom' } } } },
      }),
    ).toThrow(/on_exceed must be truncate or error/)
  })

  it('reads snake_case default_session_id (Python YAML)', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      default_session_id: 'sess-1',
    })
    const args = await configToWorkspaceArgs(cfg)
    expect(args.options.sessionId).toBe('sess-1')
  })

  it('reads snake_case index key_prefix into the index config', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      index: { type: 'redis', url: 'redis://localhost:6379/0', key_prefix: 'idx:' },
    })
    const args = await configToWorkspaceArgs(cfg)
    expect(args.options.index).toEqual({
      type: 'redis',
      url: 'redis://localhost:6379/0',
      keyPrefix: 'idx:',
    })
  })

  it('hands a redis cache to the workspace as config, not as a store', async () => {
    // The workspace builds it, so the workspace closes it; building it
    // here would leave the redis client with no owner at shutdown.
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      cache: { type: 'redis', key_prefix: 'c:', limit: 4096, max_drain_bytes: 1024 },
    })
    const args = await configToWorkspaceArgs(cfg)
    expect(args.options.cache).toEqual({
      type: 'redis',
      keyPrefix: 'c:',
      limit: 4096,
      maxDrainBytes: 1024,
    })
    const store = buildFileCache(args.options.cache)
    try {
      expect(store.outlivesProcess).toBe(true)
      expect(store.cacheLimit).toBe(4096)
      expect(store.maxDrainBytes).toBe(1024)
    } finally {
      await store.close()
    }
  })

  it('coerces the read policy and carries it onto the mount', async () => {
    const dflt = await configToWorkspaceArgs(
      loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram' } } }),
    )
    expect(dflt.options.read).toEqual({ policy: 'bounded', ttl: 600 })
    // The spec reaches the mount, not just the workspace default: the
    // carrier used to be a [vfs, mode] tuple, which dropped it.
    expect(dflt.mounts['/']?.options.read).toEqual({ policy: 'bounded', ttl: 600 })
    const perMount = await configToWorkspaceArgs(
      loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram', read: 'bounded', ttl: 30 } } }),
    )
    expect(perMount.mounts['/']?.options.read).toEqual({ policy: 'bounded', ttl: 30 })
    expect(() => loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram', read: 'soon' } } })).toThrow(
      /unknown read policy/,
    )
  })

  it('accepts a read policy in any case, at either level', async () => {
    const perMount = await configToWorkspaceArgs(
      loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram', read: 'BOUNDED', ttl: 30 } } }),
    )
    expect(perMount.mounts['/']?.options.read).toEqual({ policy: 'bounded', ttl: 30 })
    const workspace = await configToWorkspaceArgs(
      loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram' } }, read: 'BOUNDED' }),
    )
    expect(workspace.options.read).toEqual({ policy: 'bounded', ttl: 600 })
  })

  // The bound rule must be applied to the COERCED policy. Comparing the
  // raw one let `read: BOUNDED` -- a spelling both languages accept --
  // skip a rule Python enforces, so the same document loaded on one host
  // and was refused on the other.
  it('applies the bound rule to an uppercase policy too', () => {
    expect(() => loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram', read: 'BOUNDED' } } })).toThrow(
      /needs a bound/,
    )
  })

  // At the SYNC entry point. `loadWorkspaceConfig` is what the CLI runs before
  // it POSTs the document to the daemon; validating only in the async
  // builder means junk survives that hop.
  it('refuses a junk top-level read policy at the sync entry point', () => {
    expect(() => loadWorkspaceConfig({ read: 'banana', mounts: { '/': { vfs: 'ram' } } })).toThrow(
      /fresh, bounded, pinned/,
    )
  })

  it('a mount that declares no policy takes the workspace default', async () => {
    const args = await configToWorkspaceArgs(
      loadWorkspaceConfig({
        read: 'bounded',
        mounts: { '/a': { vfs: 'ram' }, '/b': { vfs: 'ram', read: 'bounded', ttl: 30 } },
      }),
    )
    expect(args.mounts['/a']?.options.read).toEqual({ policy: 'bounded', ttl: 600 })
    expect(args.mounts['/b']?.options.read).toEqual({ policy: 'bounded', ttl: 30 })
  })

  // Both ride the one options object the carrier now holds, so a build
  // that filled it for one key and overwrote it for the other would
  // silently drop a mount's limits the moment it declared a policy.
  it('carries a read policy and command_limits on the same mount', async () => {
    const args = await configToWorkspaceArgs(
      loadWorkspaceConfig({
        mounts: {
          '/': {
            vfs: 'ram',
            read: 'bounded',
            ttl: 30,
            command_limits: { cat: { max_lines: 10 } },
          },
        },
      }),
    )
    expect(args.mounts['/']?.options.read).toEqual({ policy: 'bounded', ttl: 30 })
    expect(args.mounts['/']?.options.commandLimits?.cat?.maxLines).toBe(10)
  })

  it('refuses a mount declaring fresh on a backend that cannot revalidate', async () => {
    // The config loader parses; the mount entry point judges. Keeping the verdict
    // at mount time is what makes one rule cover YAML, addMount and a
    // snapshot restore alike.
    const args = await configToWorkspaceArgs(
      loadWorkspaceConfig({ mounts: { '/a': { vfs: 'ram', read: 'fresh' } } }),
    )
    expect(() => new Workspace(args.mounts, args.options)).toThrow(
      /needs a resource that caches reads/,
    )
  })

  it('refuses a mount block whose bound and policy disagree', () => {
    // Both rules live at the config loader: once a ReadSpec exists its ttl
    // has defaulted, so `bounded` without a bound is indistinguishable
    // from `read:` left out entirely.
    expect(() => loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram', ttl: 30 } } })).toThrow(
      /ttl pins the read bound/,
    )
    expect(() => loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram', read: 'bounded' } } })).toThrow(
      /needs a bound/,
    )
  })

  it.each([['30'], [true], [1.5]])('refuses a bound of %o as not whole seconds', (junk) => {
    // pydantic coerces where this key cannot afford it: `ttl: "30"`
    // arrived as 30 there and `ttl: true` as 1 -- a mount silently
    // bounded at one second -- while this loader refused both. Same
    // bytes, two answers, which `integ/fixtures/config/rejected.json`
    // now pins.
    expect(() =>
      loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram', read: 'bounded', ttl: junk } } }),
    ).toThrow(/whole seconds/)
  })

  it.each([[0], [-1]])('refuses a bound of %s that can never expire', (bad) => {
    expect(() =>
      loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram', read: 'bounded', ttl: bad } } }),
    ).toThrow(/at least 1 second/)
  })

  it('judges the bound whatever `read:` says, and names the missing policy first', () => {
    // The type is wrong on its own terms, so it is judged before the
    // dependent-key rules -- where Python's field validator judges it,
    // ahead of the model validator carrying those rules.
    expect(() => loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram', ttl: '30' } } })).toThrow(
      /whole seconds/,
    )
    expect(() => loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram', ttl: 0 } } })).toThrow(
      /ttl pins the read bound/,
    )
  })

  it('threads per-mount backend into top-level kernelMounts and yields {} otherwise', async () => {
    const withFuse = await configToWorkspaceArgs(
      loadWorkspaceConfig({
        mounts: {
          '/data': { vfs: 'ram', backend: 'fuse', mountpoint: '/tmp/mt' },
          '/s3': { vfs: 'ram', backend: 'fuse' },
          '/logs': { vfs: 'ram' },
        },
      }),
    )
    expect(withFuse.kernelMounts).toEqual({
      '/data': ['fuse', '/tmp/mt'],
      '/s3': ['fuse', undefined],
    })
    expect('kernelMounts' in withFuse.options).toBe(false)
    const withoutFuse = await configToWorkspaceArgs(
      loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram' } } }),
    )
    expect(withoutFuse.kernelMounts).toEqual({})
    expect('kernelMounts' in withoutFuse.options).toBe(false)
  })

  it('leaves mount config snake_case keys untouched (VFS credentials)', () => {
    const cfg = loadWorkspaceConfig({
      mounts: {
        '/s3': {
          vfs: 'ram',
          config: { aws_access_key_id: 'AKIA', endpoint_url: 'http://localhost:9000' },
        },
      },
    })
    expect(cfg.mounts['/s3']?.config).toEqual({
      aws_access_key_id: 'AKIA',
      endpoint_url: 'http://localhost:9000',
    })
  })

  it('the permissions document maps to workspace args', async () => {
    // `mounts:` is infrastructure and `profiles:` is every permission
    // the deployment states, including the per-mount ones; there is no
    // workspace `permissions:` block and no `permissions:` on a mount.
    const cfg = loadWorkspaceConfig({
      mounts: {
        '/repo': { vfs: 'ram' },
        '/scratch': { vfs: 'ram', mode: 'rwx' },
      },
      profile: 'reviewer',
      profiles: {
        default: {
          cwd: '/scratch',
          env: { PAGER: 'cat' },
          mounts: { '/repo': 'r', '/scratch': 'rwx' },
          commands: { rm: PROTECTED, mv: PROTECTED, python3: 'deny' },
          paths: { hide: ['/scratch/finance'] },
        },
        reviewer: {
          mounts: { '/repo': { mode: 'r', paths: { hide: ['/repo/*.pem', '/repo/.env'] } } },
          paths: { hide: ['/repo/docs/internal'] },
          vars: { hide: ['AWS_*', 'SLACK_TOKEN'] },
        },
      },
    })
    const args = await configToWorkspaceArgs(cfg)
    expect(args.options.profile).toBe('reviewer')
    expect(args.options.profiles?.default).toEqual({
      cwd: '/scratch',
      env: { PAGER: 'cat' },
      mounts: new Map([
        ['/repo', { mode: MountMode.READ }],
        ['/scratch', { mode: MountMode.EXEC }],
      ]),
      commands: commandTree({ rm: PROTECTED, mv: PROTECTED, python3: 'deny' }),
      paths: { hide: ['/scratch/finance'] },
    })
    expect(args.options.profiles?.reviewer).toEqual({
      mounts: new Map([
        ['/repo', { mode: MountMode.READ, paths: { hide: ['/repo/*.pem', '/repo/.env'] } }],
      ]),
      paths: { hide: ['/repo/docs/internal'] },
      vars: { hide: ['AWS_*', 'SLACK_TOKEN'] },
    })
    expect(args.mounts['/scratch']?.options.mode).toBe(MountMode.EXEC)
  })

  it('a leaf with an unknown key fails at load', () => {
    // A typo like `path:` would otherwise widen the leaf into an
    // unconditional denial, and like Python it must fail at load, not
    // when the args are built.
    expect(() =>
      loadWorkspaceConfig({
        mounts: { '/data': { vfs: 'ram' } },
        profiles: {
          default: { commands: { rm: { decision: 'deny', reason: 'x', path: ['/data/prod/*'] } } },
        },
      }),
    ).toThrow(/unknown field `path`/)
  })

  it('unshipped and misspelled fields fail at load', () => {
    expect(() =>
      loadWorkspaceConfig({
        mounts: { '/data': { vfs: 'ram' } },
        profiles: { a: { hidden_paths: { paths: ['/x'] } } },
      }),
    ).toThrow(/unknown field `hidden_paths`/)
    // A mount block has no permissions of its own any more.
    expect(() =>
      loadWorkspaceConfig({
        mounts: { '/data': { vfs: 'ram', permissions: { paths: { hide: ['x'] } } } },
      }),
    ).toThrow(/unknown mount `\/data` key `permissions`/)
    expect(() =>
      loadWorkspaceConfig({
        mounts: { '/data': { vfs: 'ram' } },
        profiles: { orphan: { extends: 'gone' } },
      }),
    ).toThrow(/unknown field `extends`/)
  })

  it('an execution group puts job lists and consoles on redis', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      store: {
        type: 'ram',
        execution: {
          type: 'redis',
          url: 'redis://localhost:6379/5',
          key_prefix: 'test_execution:',
        },
      },
    })
    const args = await configToWorkspaceArgs(cfg)
    const store = args.options.store
    expect(store).toBeInstanceOf(RAMWorkspaceStateStore)
    expect(store?.namespace('ws1')).toBeInstanceOf(RAMNamespaceStore)
    const execution = store?.execution('ws1')
    expect(execution).toBeInstanceOf(RedisExecutionStore)
    const first = execution?.console('a')
    const second = execution?.console('b')
    if (!(first instanceof RedisConsoleStore) || !(second instanceof RedisConsoleStore)) {
      throw new Error('expected a RedisConsoleStore')
    }
    expect(first.keyPrefix).toBe('test_execution:ws1:execution:console:a:')
    expect(first.keyPrefix).not.toBe(second.keyPrefix)
    await store?.close()
  })

  it('a disk store keeps the execution plane in memory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-store-'))
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      store: { type: 'disk', root: dir },
    })
    const args = await configToWorkspaceArgs(cfg)
    expect(args.options.store?.execution('ws1')).toBeInstanceOf(RAMExecutionStore)
    rmSync(dir, { recursive: true, force: true })
  })

  it.each(['disk', 's3'])('an execution group refuses %s, which cannot stream', (backend) => {
    expect(() =>
      loadWorkspaceConfig({
        mounts: { '/': { vfs: 'ram' } },
        store: { type: 'ram', execution: { type: backend } },
      }),
    ).toThrow(/store\.execution/)
  })

  it('the console block is gone', () => {
    expect(() =>
      loadWorkspaceConfig({
        mounts: { '/': { vfs: 'ram' } },
        console: { type: 'redis' },
      }),
    ).toThrow()
  })
})

describe('tools section', () => {
  // Mirrors python/tests/config/test_loader.py's tools tests.
  it('parses and maps to the Workspace clis option', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/data': { vfs: 'ram' } },
      tools: {
        sl: { source: { cli: 'slack' }, machine: 'in_process', config: { token: 'x' } },
        bare: { source: { cli: 'gws' }, machine: 'in_process' },
      },
    })
    const args = await configToWorkspaceArgs(cfg)
    expect(args.options.tools).toEqual({
      sl: {
        spec: cliSpecFor('slack'),
        config: { token: 'x' },
        interfaces: { alias: 'sl', shell: true, codeMode: true, mcp: false },
      },
      bare: {
        spec: cliSpecFor('gws'),
        config: {},
        interfaces: { alias: 'bare', shell: true, codeMode: true, mcp: false },
      },
    })
  })

  it('keeps the CLI checked during configuration if its name is registered again', async () => {
    const spec = new CommandSpec({ name: 'reporter' })
    const original = new CLI({ spec, script: new ScriptSource('print(1)') })
    const program = new CLI({ spec, machine: 'box', program: '/opt/reporter' })
    const tool = { source: { cli: 'reporter' } }
    const cfg = loadWorkspaceConfig({
      mounts: {},
      tools: {
        bare: tool,
        shared: { ...tool, interfaces: { cli: 'reports', mcp: true } },
      },
    })
    registerCliSpec(original)
    const args = await configToWorkspaceArgs(cfg).finally(() => {
      unregisterCliSpec('reporter')
    })
    registerCliSpec(program)
    try {
      await expect(configToWorkspaceArgs(cfg)).rejects.toThrow(/runs on 'box', not 'in_process'/)
      const ws = new Workspace(args.mounts, args.options)
      try {
        const bare = ws.clis().get('bare')
        expect(bare?.cli).toBe(original)
        expect(bare?.codeMode).toBe(true)
        const shared = ws.clis().get('reports')
        expect(shared?.cli).toBe(original)
        expect(shared?.mcp).toBe(true)
        expect(shared?.codeMode).toBe(true)
      } finally {
        await ws.close()
      }
    } finally {
      unregisterCliSpec('reporter')
    }
  })

  it('sets code mode and MCP independently per CLI install', async () => {
    const git = { source: { cli: 'git' }, machine: 'in_process' }
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      tools: {
        git: { ...git, interfaces: { code_mode: false, mcp: true } },
        other: git,
        private: { ...git, interfaces: { cli: false, mcp: true } },
        repository: { ...git, interfaces: { cli: 'repo', code_mode: false } },
      },
    })
    const args = await configToWorkspaceArgs(cfg)
    const ws = new Workspace(args.mounts, args.options)
    try {
      const session = await ws.session('agent')
      const functions = session.toolFunctions('code')
      const tools = session.tools.mcp
      for (const name of ['git', 'other', 'private', 'repo']) {
        const status = `mcp__${name}__status`
        expect(tools.has(status)).toBe(['git', 'private'].includes(name))
        expect(functions.has(status)).toBe(['other', 'private'].includes(name))
      }
      expect((await session.shell('git --help')).exitCode).toBe(0)
      expect((await session.shell('repo --help')).exitCode).toBe(0)
      expect((await session.shell('private --help')).exitCode).toBe(127)
    } finally {
      await ws.close()
    }
  })

  it.each(['code_mode', 'mcp'])('requires a boolean for %s in a tool entry', (flag) => {
    expect(() =>
      loadWorkspaceConfig({
        mounts: { '/': { vfs: 'ram' } },
        tools: {
          git: { source: { cli: 'git' }, machine: 'in_process', interfaces: { [flag]: 'false' } },
        },
      }),
    ).toThrow(flag)
  })

  it('requires explicit Code Mode access for a sandbox program', async () => {
    const tool = { source: { program: '/opt/bin/reports' }, machine: 'box' }
    const cfg = loadWorkspaceConfig({
      mounts: {},
      machines: { box: { provider: 'docker', container: 'test' } },
      tools: { reports: tool, enabled: { ...tool, interfaces: { code_mode: true } } },
    })
    const { options } = await configToWorkspaceArgs(cfg)
    for (const name of ['reports', 'enabled']) {
      const entry = options.tools?.[name]
      expect(entry?.spec).toMatchObject({ program: '/opt/bin/reports', machine: 'box' })
      expect(entry?.config).toEqual({})
      expect(entry?.interfaces?.codeMode).toBe(name === 'enabled')
    }
  })

  it.each([
    { source: { program: 'reports' } },
    { source: { program: 'reports' }, machine: 'missing' },
    { source: { program: 'reports' }, machine: 'box', runtime: 'monty' },
    { source: { program: 'reports' }, machine: 'box', config: { arg: 1 } },
    { source: { cli: 'mcp' } },
    { source: { mcp: { from: 'env', key: 'SECRET' } } },
    { source: { mcp: 'http://example.test' }, config: { url: 'x' } },
    { source: { mcp: 'http://example.test' }, config: { flags: true } },
    { source: { mcp: 'http://example.test' }, config: { headers: 'x' } },
    { source: { openapi: 'api.yaml' }, config: { spec: 'x' } },
    { source: { cli: 'git' }, interfaces: { cli: 'bad name' } },
    { source: { unknown: 'x' } },
    { source: { mcp: { command: 'server' } } },
    { source: { mcp: { command: 'server' } }, machine: 'missing' },
    { source: { mcp: { command: 'server' } }, machine: 'host' },
    { source: { mcp: { command: 'server' } }, machine: 'box', runtime: 'monty' },
    {
      source: { mcp: { command: 'server' } },
      machine: 'box',
      config: { auth: { type: 'bearer', token: 't' } },
    },
    { source: { mcp: { command: ' ' } }, machine: 'box' },
    { source: { mcp: { command: 'server', env: {} } }, machine: 'box' },
    { source: { mcp: { command: 'server', args: '-v' } }, machine: 'box' },
  ])('rejects a bad tool before discovery %j', (tool) => {
    expect(() =>
      loadWorkspaceConfig({
        mounts: {},
        machines: { box: { provider: 'docker', container: 'test' } },
        tools: { tool },
      }),
    ).toThrow()
  })

  it.each(['mcp', 'openapi'])('requires a public %s connection field', async (kind) => {
    const pointer = { from: 'strukto', ref: 'items', key: 'sealed' }
    const cfg = loadWorkspaceConfig({
      mounts: {},
      tools: { items: { source: { [kind]: pointer } } },
    })
    await expect(configToWorkspaceArgs(cfg)).rejects.toThrow(/public/)
  })

  it.each([
    ['graphql', 'base_url'],
    ['graphql', 'baseUrl'],
    ['openapi', 'base_url'],
    ['openapi', 'baseUrl'],
  ] as const)('rejects secret pointers in %s %s before resolution', async (kind, field) => {
    const source =
      kind === 'graphql'
        ? { graphql: 'query Me { viewer { id } }' }
        : { openapi: 'https://example.test/spec' }
    const cfg = loadWorkspaceConfig({
      mounts: {},
      tools: {
        items: {
          source,
          config: { [field]: { from: 'env', key: 'SECRET_ENDPOINT' } },
        },
      },
    })
    await expect(configToWorkspaceArgs(cfg)).rejects.toThrow(/tool source must be public/)
  })

  it('live tools use named machines and literal values', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-cfg-'))
    try {
      const script = join(dir, 'pager.py')
      writeFileSync(script, "print('page')")
      const tools = {
        reports: {
          source: { program: '/opt/report' },
          machine: 'box',
          interfaces: { cli: 'sales' },
        },
        pager: { source: { script }, config: { title: '${HOST_SECRET}' } },
      }
      for (const raw of [{}, tools, { tool: { source: { cli: 'git' }, other: 1 } }]) {
        await expect(buildToolEntries(raw, new Map(), {}, true, HOST)).rejects.toThrow()
      }
      const [handles] = splitMachines({ box: { provider: 'docker', container: 'box' } })
      const machines = new Map(Object.entries(handles))
      const entries = await buildToolEntries(tools, machines, {}, true, HOST)
      expect(entries.reports?.spec).toMatchObject({ program: '/opt/report' })
      expect(entries.reports?.interfaces).toEqual({
        alias: 'sales',
        shell: true,
        codeMode: false,
        mcp: false,
      })
      expect(entries.pager?.spec).toMatchObject({ script: { source: "print('page')" } })
      expect(entries.pager?.config).toEqual({ title: '${HOST_SECRET}' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('live tools without a file host can use builtins and refuse file sources', async () => {
    const git = { source: { cli: 'git' } }
    const entries = await buildToolEntries({ git }, new Map(), {}, true)
    expect(entries.git?.spec).toBe(cliSpecFor('git'))
    for (const source of [
      { script: 'script.py' },
      { functions: 'tool.py' },
      { cli: './tool.js:CLI' },
      { openapi: 'openapi.json' },
    ]) {
      await expect(buildToolEntries({ tool: { source } }, new Map(), {}, true)).rejects.toThrow(
        'this host cannot',
      )
    }
  })

  it('refuses unknown keys in a tool entry', () => {
    expect(() =>
      loadWorkspaceConfig({
        mounts: { '/data': { vfs: 'ram' } },
        tools: { sl: { source: { cli: 'slack' }, mode: 'write', machine: 'in_process' } },
      }),
    ).toThrow(/unknown tools entry 'sl' key `mode`/)
  })

  it('a script entry synthesizes a spec', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-cfg-'))
    writeFileSync(join(dir, 'pager.py'), "print('page')")
    writeFileSync(
      join(dir, 'ws.yaml'),
      'mounts:\n  /data:\n    vfs: ram\n' +
        'tools:\n  pager:\n    source: {script: pager.py}\n    machine: in_process\n' +
        '    config:\n      page_size: 20\n',
    )
    const cfg = loadWorkspaceConfigFile(join(dir, 'ws.yaml'))
    const args = await configToWorkspaceArgs(cfg)
    const { spec, config } = args.options.tools?.pager ?? {}
    expect(spec).toBeInstanceOf(CLI)
    expect((spec as CLI).spec.name).toBe('pager')
    expect((spec as CLI).script).toEqual(new ScriptSource("print('page')"))
    expect((spec as CLI).machine).toBe('in_process')
    expect((spec as CLI).runtime).toBeNull()
    expect(config).toEqual({ page_size: 20 })
    rmSync(dir, { recursive: true, force: true })
  })

  it('a .mjs script stamps the language and the module bit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-cfg-'))
    writeFileSync(join(dir, 'pager.mjs'), "console.log('page')")
    writeFileSync(
      join(dir, 'ws.yaml'),
      'mounts:\n  /data:\n    vfs: ram\ntools:\n  pager:\n    source: {script: pager.mjs}\n    machine: in_process\n',
    )
    const cfg = loadWorkspaceConfigFile(join(dir, 'ws.yaml'))
    const args = await configToWorkspaceArgs(cfg)
    const { spec } = args.options.tools?.pager ?? {}
    // The module bit rides on the spec because the path is gone once
    // the source is embedded, and an ES module needs the engine's
    // module mode or `import` fails.
    expect((spec as CLI).script).toEqual(new ScriptSource("console.log('page')", 'js', true))
    rmSync(dir, { recursive: true, force: true })
  })

  it('a plain .js script is not a module', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-cfg-'))
    writeFileSync(join(dir, 'pager.js'), "console.log('page')")
    writeFileSync(
      join(dir, 'ws.yaml'),
      'mounts:\n  /data:\n    vfs: ram\ntools:\n  pager:\n    source: {script: pager.js}\n    machine: in_process\n',
    )
    const cfg = loadWorkspaceConfigFile(join(dir, 'ws.yaml'))
    const args = await configToWorkspaceArgs(cfg)
    const { spec } = args.options.tools?.pager ?? {}
    expect((spec as CLI).script?.language).toBe('js')
    expect((spec as CLI).script?.module).toBe(false)
    rmSync(dir, { recursive: true, force: true })
  })

  it('a functions file becomes the CLI its functions make', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-cfg-'))
    const source =
      'def quote(weight: float) -> float:\n    """Price a shipment."""\n    return weight * 5\n'
    writeFileSync(join(dir, 'orders.py'), source)
    const cfg = loadWorkspaceConfig({
      mounts: { '/data': { vfs: 'ram' } },
      tools: { orders: { source: { functions: join(dir, 'orders.py') }, machine: 'in_process' } },
    })
    const args = await configToWorkspaceArgs(cfg)
    const { spec: built, config } = args.options.tools?.orders ?? {}
    expect((built as CLI).spec.subcommands.map((node) => node.name)).toEqual(['quote'])
    expect((built as CLI).functions?.source).toBe(source)
    expect(config ?? {}).toEqual({})
    rmSync(dir, { recursive: true, force: true })
  })

  it('a functions path rebases on the config dir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-cfg-'))
    writeFileSync(
      join(dir, 'orders.py'),
      'def quote(weight: float) -> float:\n    """Price."""\n    return 1\n',
    )
    writeFileSync(
      join(dir, 'ws.yaml'),
      'mounts:\n  /data:\n    vfs: ram\n' +
        'tools:\n  orders:\n    source: {functions: ./orders.py}\n    machine: in_process\n',
    )
    const cfg = loadWorkspaceConfigFile(join(dir, 'ws.yaml'))
    const args = await configToWorkspaceArgs(cfg)
    const { spec: built } = args.options.tools?.orders ?? {}
    expect((built as CLI).spec.subcommands.map((node) => node.name)).toEqual(['quote'])
    rmSync(dir, { recursive: true, force: true })
  })

  it('a functions entry must reference a python file', async () => {
    for (const value of ['orders.js', 'def f():\n    pass\n']) {
      const cfg = loadWorkspaceConfig({
        mounts: { '/data': { vfs: 'ram' } },
        tools: { orders: { source: { functions: value }, machine: 'in_process' } },
      })
      await expect(configToWorkspaceArgs(cfg)).rejects.toThrow(/must reference a .py file/)
    }
  })

  it('requires exactly one tool source', () => {
    for (const source of [{ cli: 'slack', script: 'pager.py' }, {}]) {
      expect(() => loadWorkspaceConfig({ mounts: {}, tools: { sl: { source } } })).toThrow(
        /exactly one/,
      )
    }
  })

  it('a cli entry refuses a cli on another machine', async () => {
    registerCliSpec(
      new CLI({
        spec: new CommandSpec({ name: 'hostpager' }),
        script: new ScriptSource('print(1)'),
        machine: 'host',
      }),
    )
    try {
      const cfg = loadWorkspaceConfig({
        mounts: { '/data': { vfs: 'ram' } },
        tools: { p: { source: { cli: 'hostpager' }, machine: 'in_process' } },
      })
      await expect(configToWorkspaceArgs(cfg)).rejects.toThrow(/runs on 'host', not 'in_process'/)
    } finally {
      unregisterCliSpec('hostpager')
    }
  })

  it('a cli entry installs a registered CLI from another core copy as it is', async () => {
    // Another copy of core builds a CLI this one's constructor would refuse
    // (its client is not this copy's configClient), so the machine check
    // reads the registered object and passes it through untouched.
    const local = new CLI({
      spec: new CommandSpec({ name: 'foreignpager' }),
      script: new ScriptSource('print(1)'),
      machine: 'in_process',
    })
    const foreign = Object.assign({}, local, { client: () => null }) as unknown as CLI
    registerCliSpec(foreign)
    try {
      const { options } = await configToWorkspaceArgs(
        loadWorkspaceConfig({
          mounts: { '/data': { vfs: 'ram' } },
          tools: { p: { source: { cli: 'foreignpager' }, machine: 'in_process' } },
        }),
      )
      expect(options.tools?.p?.spec).toBe(foreign)
    } finally {
      unregisterCliSpec('foreignpager')
    }
  })

  it('a cli entry runs in process only', async () => {
    const mounts = { '/data': { vfs: 'ram' } }
    await configToWorkspaceArgs(
      loadWorkspaceConfig({
        mounts,
        tools: { sl: { source: { cli: 'slack' }, machine: 'in_process' } },
      }),
    )
    expect(() =>
      loadWorkspaceConfig({ mounts, tools: { sl: { source: { cli: 'slack' }, machine: 'host' } } }),
    ).toThrow(/runs on in_process only/)
    expect(() =>
      loadWorkspaceConfig({
        mounts,
        tools: { sl: { source: { cli: 'slack' }, runtime: 'monty', machine: 'in_process' } },
      }),
    ).toThrow(/it takes script/)
    await configToWorkspaceArgs(
      loadWorkspaceConfig({
        mounts,
        tools: { sl: { source: { cli: 'slack' }, machine: 'in_process', runtime: null } },
      }),
    )
  })

  it('defaults local tools to in_process and rejects null machine names', () => {
    for (const source of [{ cli: 'slack' }, { script: 'pager.py' }]) {
      const mounts = { '/data': { vfs: 'ram' } }
      expect(() => loadWorkspaceConfig({ mounts, tools: { sl: { source } } })).not.toThrow()
      expect(() =>
        loadWorkspaceConfig({ mounts, tools: { sl: { source, machine: null } } }),
      ).toThrow(/machine must be a string/)
    }
  })

  it('a script entry refuses a secrets pointer', () => {
    // A script's config is opaque: nothing declares which key is a
    // credential, so the snapshot captures it verbatim, and a pointer
    // resolved into it would be written out as the value it fetched. A
    // script reads a credential from a managed env var instead.
    expect(() =>
      loadWorkspaceConfig({
        mounts: { '/data': { vfs: 'ram' } },
        tools: {
          pager: {
            source: { script: 'pager.py' },
            machine: 'in_process',
            config: { token: { from: 'env', key: 'PAGER_TOKEN' } },
          },
        },
      }),
    ).toThrow(/tools entry 'pager'.*opaque/)
    // A literal in a script's config is the script's own business.
    const cfg = loadWorkspaceConfig({
      mounts: { '/data': { vfs: 'ram' } },
      tools: {
        pager: { source: { script: 'pager.py' }, machine: 'in_process', config: { verbose: true } },
      },
    })
    expect(cfg.tools?.pager?.config).toEqual({ verbose: true })
  })
})

// Mirrors python/tests/config/test_loader.py's machines `runtime:` cases. A
// machine's runtime carrying a colon names a Runtime subclass the way
// `vfs:` names a backend, so a deployment ships a runtime as a file
// with no host program calling registerRuntime.
describe('machines runtime: reference', () => {
  // Core's source, the core these tests run (vitest.config.ts): the loader
  // checks the class against its own Runtime, so the file must extend that one.
  const CORE = pathToFileURL(
    resolve(fileURLToPath(import.meta.url), '../../../core/src/index.ts'),
  ).href
  const BOX =
    `import {LINE_EXECUTOR, Runtime} from ${JSON.stringify(CORE)}\n` +
    'export class EchoBox extends Runtime {\n' +
    '  [LINE_EXECUTOR] = true\n' +
    "  name = 'echobox'\n" +
    "  constructor(options = {}) { super(options, ['nvidia-smi']) }\n" +
    '  async runLine(_e, _p, _t, ctx, output) {\n' +
    '    await output(new TextEncoder().encode(`box:${ctx.flags.c}\\n`))\n' +
    '    return { exitCode: 0 }\n' +
    '  }\n' +
    '}\n' +
    "export const NOT_A_RUNTIME = { name: 'nope' }\n"

  it('builds a runtime out of a file next to the config, with the entry captures', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-rt-'))
    writeFileSync(join(dir, 'box.mjs'), BOX)
    writeFileSync(
      join(dir, 'ws.yaml'),
      'mounts:\n  /data:\n    vfs: ram\n' +
        'machines:\n  gpu:\n    provider: in_process\n    runtime: ./box.mjs:EchoBox\n' +
        '    captures: [nvidia-smi, rocm-smi]\n' +
        '  bare: {provider: in_process, runtime: ./box.mjs:EchoBox}\n',
    )
    const cfg = loadWorkspaceConfigFile(join(dir, 'ws.yaml'))
    expect(cfg.machines?.gpu?.runtime).toBe(`${join(dir, 'box.mjs')}:EchoBox`)
    const args = await configToWorkspaceArgs(cfg)
    const { gpu: box, bare } = machinesOf(args)
    expect(box).toBeInstanceOf(Runtime)
    expect((box as Runtime).name).toBe('gpu')
    expect((box as Runtime).captures).toEqual(['nvidia-smi', 'rocm-smi'])
    expect((bare as Runtime).captures).toEqual(['nvidia-smi'])
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps a referenced runtime on a copy, and refuses a sandbox on it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-rt-'))
    writeFileSync(join(dir, 'box.mjs'), BOX)
    writeFileSync(
      join(dir, 'ws.yaml'),
      'mounts:\n  /data:\n    vfs: ram\n' +
        'machines:\n  gpu: {provider: in_process, runtime: ./box.mjs:EchoBox}\n',
    )
    const args = await configToWorkspaceArgs(loadWorkspaceConfigFile(join(dir, 'ws.yaml')))
    const ws = new Workspace(args.mounts, args.options)
    const copied = await ws.copy()
    try {
      expect(copied.engines().map((r) => r.name)).toEqual(['gpu'])
      const run = await copied.shell('nvidia-smi -L')
      expect(new TextDecoder().decode(run.stdout)).toMatch(/^box:/)
    } finally {
      await copied.close()
      await ws.close()
    }
    writeFileSync(
      join(dir, 'ws.yaml'),
      'mounts:\n  /data:\n    vfs: ram\n' +
        'machines:\n  gpu:\n    provider: in_process\n    runtime: ./box.mjs:EchoBox\n' +
        '    sandbox: {fs_writable: [/tmp]}\n',
    )
    await expect(
      configToWorkspaceArgs(loadWorkspaceConfigFile(join(dir, 'ws.yaml'))),
    ).rejects.toThrow("machine 'gpu': only a host takes a sandbox")
    rmSync(dir, { recursive: true, force: true })
  })

  it('refuses an unknown entry key on a referenced runtime', async () => {
    // A referenced class takes the entry's other keys as its config, so a
    // typo fails the way it does for a builtin runtime instead of leaving
    // it on its class defaults.
    const dir = mkdtempSync(join(tmpdir(), 'mirage-rt-'))
    writeFileSync(join(dir, 'box.mjs'), BOX)
    writeFileSync(
      join(dir, 'ws.yaml'),
      'mounts:\n  /data:\n    vfs: ram\n' +
        'machines:\n  box:\n    provider: in_process\n    runtime: ./box.mjs:EchoBox\n' +
        '    captuers: [nvidia-smi, rocm-smi]\n',
    )
    await expect(
      configToWorkspaceArgs(loadWorkspaceConfigFile(join(dir, 'ws.yaml'))),
    ).rejects.toThrow(/unknown runtime config key 'captuers'/)
    rmSync(dir, { recursive: true, force: true })
  })

  it('refuses a ref that is not a Runtime subclass, and one that does not load', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-rt-'))
    writeFileSync(join(dir, 'box.mjs'), BOX)
    writeFileSync(
      join(dir, 'ws.yaml'),
      'mounts:\n  /data:\n    vfs: ram\n' +
        'machines:\n  box: {provider: in_process, runtime: ./box.mjs:NOT_A_RUNTIME}\n',
    )
    await expect(
      configToWorkspaceArgs(loadWorkspaceConfigFile(join(dir, 'ws.yaml'))),
    ).rejects.toThrow('is not a Runtime subclass')
    writeFileSync(
      join(dir, 'ws.yaml'),
      'mounts:\n  /data:\n    vfs: ram\n' +
        'machines:\n  box: {provider: in_process, runtime: ./missing.mjs:EchoBox}\n',
    )
    await expect(
      configToWorkspaceArgs(loadWorkspaceConfigFile(join(dir, 'ws.yaml'))),
    ).rejects.toThrow('cannot load script')
    rmSync(dir, { recursive: true, force: true })
  })
})

// Mirrors python/tests/config/test_loader.py's mounts `vfs:` cases.
// A `vfs` value carrying a colon names a class the same way `cli:`
// names a spec, which is what lets a deployment mount its own backend
// from YAML without registering a factory in a host program.
describe('mounts vfs: reference', () => {
  const CORE_RES = pathToFileURL(
    resolve(fileURLToPath(import.meta.url), '../../../core/src/index.ts'),
  ).href
  const BACKEND =
    `import {RAMVFS} from ${JSON.stringify(CORE_RES)}\n` +
    'export class WikiVFS extends RAMVFS {}\n'

  it('builds a VFS out of a file next to the config', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-res-'))
    writeFileSync(join(dir, 'wiki.mjs'), BACKEND)
    writeFileSync(join(dir, 'ws.yaml'), 'mounts:\n  /wiki:\n    vfs: ./wiki.mjs:WikiVFS\n')
    const cfg = loadWorkspaceConfigFile(join(dir, 'ws.yaml'))
    const args = await configToWorkspaceArgs(cfg)
    expect(args.mounts['/wiki']?.vfs.constructor.name).toBe('WikiVFS')
    rmSync(dir, { recursive: true, force: true })
  })

  it('rebases a relative ref onto the config file directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-res-'))
    writeFileSync(join(dir, 'wiki.mjs'), BACKEND)
    writeFileSync(join(dir, 'ws.yaml'), 'mounts:\n  /wiki:\n    vfs: ./wiki.mjs:WikiVFS\n')
    const cfg = loadWorkspaceConfigFile(join(dir, 'ws.yaml'))
    expect(cfg.mounts['/wiki']?.vfs).toBe(`${join(dir, 'wiki.mjs')}:WikiVFS`)
    rmSync(dir, { recursive: true, force: true })
  })

  it('leaves a package specifier alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-res-'))
    writeFileSync(join(dir, 'ws.yaml'), 'mounts:\n  /wiki:\n    vfs: my-backends:WikiVFS\n')
    const cfg = loadWorkspaceConfigFile(join(dir, 'ws.yaml'))
    expect(cfg.mounts['/wiki']?.vfs).toBe('my-backends:WikiVFS')
    rmSync(dir, { recursive: true, force: true })
  })

  it('leaves a registry name alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-res-'))
    writeFileSync(join(dir, 'ws.yaml'), 'mounts:\n  /data:\n    vfs: ram\n')
    const cfg = loadWorkspaceConfigFile(join(dir, 'ws.yaml'))
    expect(cfg.mounts['/data']?.vfs).toBe('ram')
    rmSync(dir, { recursive: true, force: true })
  })
})

// Mirrors python/tests/config/test_loader.py's `cli: ./tool.py:TREE`
// cases. A `cli` value carrying a colon points at code rather than
// naming a registered spec, which is what lets a deployment install its
// own program tree from YAML instead of from a host program.
describe('tools CLI reference', () => {
  // The fixture lives in a tmpdir with no node_modules of its own, so it
  // imports core by URL. A real deployment's file sits in its own project
  // and writes the bare specifier. Core is ESM-only with no `require`
  // condition, so createRequire cannot resolve it and the path is spelled
  // against this monorepo's layout: core's source, which is the core these
  // tests run (vitest.config.ts), so the fixture's classes are the loader's.
  const CORE = pathToFileURL(
    resolve(fileURLToPath(import.meta.url), '../../../core/src/index.ts'),
  ).href
  const SPEC =
    `import {CLI, CLIHandler, CommandSpec} from ${JSON.stringify(CORE)}\n` +
    "export const TALLY = new CLI({spec: new CommandSpec({name: 'tally'}), handlers: {'': new CLIHandler({fn: async () => null})}, configModel: input => input})\n"

  it('loads a spec out of a file next to the config', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-ref-'))
    writeFileSync(join(dir, 'tally.mjs'), SPEC)
    writeFileSync(
      join(dir, 'ws.yaml'),
      'mounts:\n  /data:\n    vfs: ram\n' +
        'tools:\n  tally:\n    source: {cli: ./tally.mjs:TALLY}\n    machine: in_process\n    config:\n      unit: kg\n',
    )
    const cfg = loadWorkspaceConfigFile(join(dir, 'ws.yaml'))
    const args = await configToWorkspaceArgs(cfg)
    const { spec, config } = args.options.tools?.tally ?? {}
    expect(spec).toBeInstanceOf(CLI)
    expect((spec as CLI).spec.name).toBe('tally')
    expect(config).toEqual({ unit: 'kg' })
    rmSync(dir, { recursive: true, force: true })
  })

  it('reconstructs a valid foreign registration and retains its handlers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-ref-'))
    writeFileSync(
      join(dir, 'foreign.mjs'),
      SPEC.replace('export const TALLY = ', 'const original = ') +
        'export const TALLY = {...original}\n',
    )
    const cfg = loadWorkspaceConfig({
      mounts: { '/data': { vfs: 'ram' } },
      tools: {
        tally: {
          source: { cli: `${join(dir, 'foreign.mjs')}:TALLY` },
          machine: 'in_process',
          config: { unit: 'kg' },
        },
      },
    })
    const args = await configToWorkspaceArgs(cfg)
    const { spec: cli, config } = args.options.tools?.tally ?? {}
    expect(cli).toBeInstanceOf(CLI)
    if (!(cli instanceof CLI)) throw new Error('missing reconstructed CLI')
    expect(cli.spec.name).toBe('tally')
    expect(cli.spec.subcommands).toEqual([])
    expect(typeof cli.handlers['']?.fn).toBe('function')
    expect(config).toEqual({ unit: 'kg' })
    rmSync(dir, { recursive: true, force: true })
  })

  // The rebase is the whole reason a relative ref is usable: without it
  // the pointer reaches loadAttr relative and resolves against whatever
  // directory the server happens to be running in.
  it('rebases a relative ref onto the config file directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-ref-'))
    writeFileSync(join(dir, 'tally.mjs'), SPEC)
    writeFileSync(
      join(dir, 'ws.yaml'),
      'mounts:\n  /data:\n    vfs: ram\ntools:\n  tally:\n    source: {cli: ./tally.mjs:TALLY}\n    machine: in_process\n',
    )
    const cfg = loadWorkspaceConfigFile(join(dir, 'ws.yaml'))
    expect(cfg.tools?.tally?.source).toEqual({ cli: `${join(dir, 'tally.mjs')}:TALLY` })
    rmSync(dir, { recursive: true, force: true })
  })

  // A package specifier is Node's to resolve, not the filesystem's, so
  // it must survive the rebase untouched.
  it('leaves a package specifier alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-ref-'))
    writeFileSync(
      join(dir, 'ws.yaml'),
      'mounts:\n  /data:\n    vfs: ram\ntools:\n  jira:\n    source: {cli: my-clis:JIRA}\n    machine: in_process\n',
    )
    const cfg = loadWorkspaceConfigFile(join(dir, 'ws.yaml'))
    expect(cfg.tools?.jira?.source).toEqual({ cli: 'my-clis:JIRA' })
    rmSync(dir, { recursive: true, force: true })
  })

  it('resolves a bare name to the checked CLI', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/data': { vfs: 'ram' } },
      tools: { sl: { source: { cli: 'slack' }, machine: 'in_process' } },
    })
    const args = await configToWorkspaceArgs(cfg)
    expect(args.options.tools?.sl?.spec).toBe(cliSpecFor('slack'))
  })

  it('refuses a ref that resolves to something other than a CLI', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-ref-'))
    writeFileSync(join(dir, 'nope.mjs'), 'export const TALLY = {name: "tally"}\n')
    const cfg = loadWorkspaceConfig({
      mounts: { '/data': { vfs: 'ram' } },
      tools: {
        tally: { source: { cli: `${join(dir, 'nope.mjs')}:TALLY` }, machine: 'in_process' },
      },
    })
    await expect(configToWorkspaceArgs(cfg)).rejects.toThrow(/is not a CLI/)
    rmSync(dir, { recursive: true, force: true })
  })

  // A class name is not proof: dispatch reads grammar and handler bindings
  // at every level, so a value that only answers to the name crashes on
  // the first line an agent types instead of failing the create.
  it('refuses an impostor class named CLI', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-ref-'))
    writeFileSync(
      join(dir, 'impostor.mjs'),
      'class CLI { constructor() { this.name = "tally" } }\n' + 'export const TALLY = new CLI()\n',
    )
    const cfg = loadWorkspaceConfig({
      mounts: { '/data': { vfs: 'ram' } },
      tools: {
        tally: { source: { cli: `${join(dir, 'impostor.mjs')}:TALLY` }, machine: 'in_process' },
      },
    })
    await expect(configToWorkspaceArgs(cfg)).rejects.toThrow(/is not a CLI/)
    rmSync(dir, { recursive: true, force: true })
  })

  it('refuses a tree whose subcommand is malformed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-ref-'))
    writeFileSync(
      join(dir, 'deep.mjs'),
      'export const TALLY = {spec: {name: "tally", aliases: [], arguments: [], addHelp: true, allowAbbrev: true,\n' +
        '  subcommands: [{name: "sum", aliases: [], arguments: []}]}, handlers: {sum: {fn: () => null, write: false, limit: null}}}\n',
    )
    const cfg = loadWorkspaceConfig({
      mounts: { '/data': { vfs: 'ram' } },
      tools: {
        tally: { source: { cli: `${join(dir, 'deep.mjs')}:TALLY` }, machine: 'in_process' },
      },
    })
    await expect(configToWorkspaceArgs(cfg)).rejects.toThrow(/is not a CLI/)
    rmSync(dir, { recursive: true, force: true })
  })

  // The rebase must not touch a package specifier: Node resolves it, and
  // scoped and subpath names carry slashes that Python's `/` test would
  // have read as a path.
  it('leaves scoped and subpath specifiers alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-ref-'))
    writeFileSync(
      join(dir, 'ws.yaml'),
      'mounts:\n  /data:\n    vfs: ram\ntools:\n' +
        '  a:\n    source: {cli: "@scope/my-clis:JIRA"}\n    machine: in_process\n' +
        '  b:\n    source: {cli: my-clis/specs:JIRA}\n    machine: in_process\n',
    )
    const cfg = loadWorkspaceConfigFile(join(dir, 'ws.yaml'))
    expect(cfg.tools?.a?.source).toEqual({ cli: '@scope/my-clis:JIRA' })
    expect(cfg.tools?.b?.source).toEqual({ cli: 'my-clis/specs:JIRA' })
    rmSync(dir, { recursive: true, force: true })
  })

  it('reports a ref whose file is missing', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/data': { vfs: 'ram' } },
      tools: { tally: { source: { cli: '/nonexistent/tally.mjs:TALLY' }, machine: 'in_process' } },
    })
    await expect(configToWorkspaceArgs(cfg)).rejects.toThrow(/cannot load script/)
  })

  it('reports a ref whose export is missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-ref-'))
    writeFileSync(join(dir, 'other.mjs'), 'export const OTHER = 1\n')
    const cfg = loadWorkspaceConfig({
      mounts: { '/data': { vfs: 'ram' } },
      tools: {
        tally: { source: { cli: `${join(dir, 'other.mjs')}:TALLY` }, machine: 'in_process' },
      },
    })
    await expect(configToWorkspaceArgs(cfg)).rejects.toThrow(/"TALLY" not found in/)
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('CLI to daemon round trip', () => {
  it('the shape a CLI sends passes the daemon check unchanged', () => {
    // `workspace create` checks the file client-side (env interpolation
    // needs the user's shell) and POSTs the result; the daemon runs the
    // same check on what arrives. Camelizing before sending would force
    // the loader to accept its own output, and with it the camelCase
    // spellings Python refuses.
    const dir = mkdtempSync(join(tmpdir(), 'mirage-wire-'))
    const file = join(dir, 'w.yaml')
    writeFileSync(
      file,
      [
        'mounts:',
        '  /:',
        '    vfs: ram',
        'default_session_id: mysess',
        'cache:',
        '  type: ram',
        '  limit: 256MB',
        '  max_drain_bytes: 1048576',
        '',
      ].join('\n'),
    )
    const wire = checkWorkspaceConfigFile(file)
    expect(Object.keys(wire)).toContain('default_session_id')
    const cfg = loadWorkspaceConfig(wire)
    expect(cfg.defaultSessionId).toBe('mysess')
    rmSync(dir, { recursive: true, force: true })
  })

  it('rebases each policy program path onto the config dir before loading it', async () => {
    // The check entry point validates the profile without reading its
    // programs: reading at validation resolved `roles/x.py` against the
    // process cwd (this test's cwd is the package, not the config dir),
    // so checking a file config from anywhere else failed with ENOENT.
    const dir = mkdtempSync(join(tmpdir(), 'mirage-profile-policy-'))
    mkdirSync(join(dir, 'roles'))
    writeFileSync(join(dir, 'roles', 'x.py'), "print('')\n")
    writeFileSync(join(dir, 'roles', 'y.py'), 'pass\n')
    const file = join(dir, 'w.yaml')
    writeFileSync(
      file,
      [
        'mounts:',
        '  /data:',
        '    vfs: ram',
        'profiles:',
        '  release:',
        '    policy:',
        '      pre_command:',
        '        - {script: roles/x.py, runtime: monty}',
        '        - {script: roles/y.py, runtime: {name: pyodide, config: {}}}',
        '',
      ].join('\n'),
    )
    const wire = checkWorkspaceConfigFile(file)
    const profiles = wire.profiles as Record<
      string,
      { policy: Record<string, { script: string }[]> }
    >
    expect(profiles.release?.policy.pre_command?.map((p) => p.script)).toEqual([
      join(dir, 'roles', 'x.py'),
      join(dir, 'roles', 'y.py'),
    ])
    const args = await configToWorkspaceArgs(loadWorkspaceConfigFile(file))
    const [first, second] = args.options.profiles?.release?.policy?.preCommand ?? []
    expect(first?.script).toBeInstanceOf(ScriptSource)
    expect((first?.script as ScriptSource).source).toBe("print('')\n")
    expect(first?.runtime).toBe('monty')
    expect((second?.script as ScriptSource).source).toBe('pass\n')
    expect(second?.runtime).toEqual({ name: 'pyodide', config: {} })
    rmSync(dir, { recursive: true, force: true })
  })

  it('runs a profile policy that states no runtime on monty', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-profile-policy-'))
    mkdirSync(join(dir, 'roles'))
    writeFileSync(join(dir, 'roles', 'x.py'), "print('')\n")
    const file = join(dir, 'w.yaml')
    writeFileSync(
      file,
      [
        'mounts:',
        '  /data:',
        '    vfs: ram',
        'profiles:',
        '  release: {policy: {pre_command: [{script: roles/x.py}]}}',
        '',
      ].join('\n'),
    )
    const args = await configToWorkspaceArgs(loadWorkspaceConfigFile(file))
    const [only] = args.options.profiles?.release?.policy?.preCommand ?? []
    expect(only?.runtime).toBe('monty')
    rmSync(dir, { recursive: true, force: true })
  })
})

// integ/fixtures/config/*.json are the contract: the python suite
// (tests/config/test_loader.py) reads the same files, so a config that
// loads in one language and not the other fails a test until both
// loaders agree. The accepted half is one file per subject: every config
// block that is not a permission verb, then a verb each.
const ACCEPTED_FIXTURES = ['blocks', 'commands'] as const

/** The machines a config built, by name. */
function machinesOf(args: { options: { machines?: unknown } }): Record<string, unknown> {
  return (args.options.machines ?? {}) as Record<string, unknown>
}

function fixtureCases(
  name: string,
): { name: string; error?: string; config: Record<string, unknown> }[] {
  const path = fileURLToPath(
    new URL(`../../../../integ/fixtures/config/${name}.json`, import.meta.url),
  )
  return (
    JSON.parse(readFileSync(path, 'utf8')) as {
      cases: { name: string; error?: string; config: Record<string, unknown> }[]
    }
  ).cases
}

describe('shared rejection fixture', () => {
  const cases = fixtureCases('rejected')

  it('has cases', () => {
    expect(cases.length).toBeGreaterThan(0)
  })

  it.each(cases)('refuses $name', ({ config, error }) => {
    // Where a case names the phrase, both loaders must say it.
    if (error === undefined) expect(() => loadWorkspaceConfig(config)).toThrow()
    else expect(() => loadWorkspaceConfig(config)).toThrow(error)
  })
})

describe('shared YAML scalars', () => {
  const path = new URL('../../../../integ/fixtures/config/yaml.json', import.meta.url)
  const { cases } = JSON.parse(readFileSync(path, 'utf8')) as {
    cases: { name: string; yaml: string; config?: Record<string, unknown> }[]
  }

  it.each(cases)('$name', ({ yaml, config }) => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-yaml-'))
    const file = join(dir, 'workspace.yaml')
    try {
      writeFileSync(file, yaml)
      if (config === undefined) {
        expect(() => loadWorkspaceConfigFile(file)).toThrow()
      } else {
        expect(loadWorkspaceConfigFile(file)).toEqual(loadWorkspaceConfig(config))
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe.each(ACCEPTED_FIXTURES)('shared acceptance fixture: %s', (fixture) => {
  // The key tables are copied by hand from Python's models, so the drift
  // this catches is a field added there and never mirrored here: every
  // key of every block appears in the accepted set, and an unmirrored one
  // comes back as `unknown ... key`.
  const cases = fixtureCases(fixture)

  it('has cases', () => {
    expect(cases.length).toBeGreaterThan(0)
  })

  it.each(cases)('accepts $name', ({ config }) => {
    expect(() => loadWorkspaceConfig(config)).not.toThrow()
  })
})

describe('shared acceptance fixture cache and index blocks', () => {
  // The same keys are held a second time, camelCase, by the code entry point
  // in core; a key accepted here and refused there would load a config
  // the workspace then refuses to build.
  const mountIndexes = (config: Record<string, unknown>): unknown[] =>
    Object.values((config.mounts ?? {}) as Record<string, { index?: unknown }>)
      .map((block) => block.index)
      .filter((index) => index != null)
  const cases = ACCEPTED_FIXTURES.flatMap((fixture) => fixtureCases(fixture)).filter(
    ({ config }) => config.cache != null || config.index != null || mountIndexes(config).length > 0,
  )

  it('has a redis cache case and a redis index case', () => {
    const types = cases.map(({ config }) => [
      (config.cache as { type?: unknown } | undefined)?.type,
      (config.index as { type?: unknown } | undefined)?.type,
    ])
    expect(types.some(([cache]) => cache === 'redis')).toBe(true)
    expect(types.some(([, index]) => index === 'redis')).toBe(true)
  })

  it.each(cases)('builds the cache and index of $name', ({ config }) => {
    const { cache, index, mounts } = loadWorkspaceConfig(config)
    if (cache != null) expect(() => normalizeCacheConfig(cache)).not.toThrow()
    if (index != null) expect(() => normalizeIndexConfig(index)).not.toThrow()
    for (const { index: own } of Object.values(mounts)) {
      if (own != null) expect(() => normalizeIndexConfig(own)).not.toThrow()
    }
  })
})

describe('env block', () => {
  it('parses literal and managed entries, ${VAR} interpolated', () => {
    const cfg = loadWorkspaceConfig(
      {
        mounts: { '/data': { vfs: 'ram' } },
        env: {
          GREETING: 'hello ${WHO}',
          EDITOR: { value: 'vim', readonly: true, export: false },
          TOKEN: { from: 'aws-sm', ref: 'prod/tokens', key: 'api', fetch: 'eager' },
          HOME_DIR: { from: 'env' },
        },
      },
      { WHO: 'world' },
    )
    expect(cfg.env).toEqual({
      GREETING: 'hello world',
      EDITOR: { value: 'vim', readonly: true, export: false },
      TOKEN: { from: 'aws-sm', ref: 'prod/tokens', key: 'api', fetch: 'eager' },
      HOME_DIR: { from: 'env' },
    })
  })

  it('is absent by default and absent from the workspace args', async () => {
    const cfg = loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram' } } })
    expect(cfg.env).toBeUndefined()
    const args = await configToWorkspaceArgs(cfg)
    expect('env' in args.options).toBe(false)
  })

  it('passes the block through to the workspace options', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      env: { APP: 'integ', T: { from: 'env' } },
    })
    const args = await configToWorkspaceArgs(cfg)
    expect(args.options.env).toEqual({ APP: 'integ', T: { from: 'env' } })
  })

  it('surfaces entry refusals as config errors naming the variable', () => {
    const base = { mounts: { '/': { vfs: 'ram' } } }
    expect(() => loadWorkspaceConfig({ ...base, env: { X: { value: 'v', from: 'env' } } })).toThrow(
      /env\.X.*not both/,
    )
    expect(() =>
      loadWorkspaceConfig({ ...base, env: { X: { from: 'env', export: false } } }),
    ).toThrow(/always exported/)
    expect(() => loadWorkspaceConfig({ ...base, env: { X: { value: 'v', key: 'k' } } })).toThrow(
      /managed entries/,
    )
    expect(() => loadWorkspaceConfig({ ...base, env: { X: 5 } })).toThrow(
      /env\.X.*string or a mapping/,
    )
    expect(() => loadWorkspaceConfig({ ...base, env: 'nope' })).toThrow(/must be a mapping/)
  })
})

describe('the secrets block', () => {
  it('declares instances and keeps their config keys verbatim', () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      secrets: {
        sm: {
          source: 'aws-sm',
          config: { region: 'us-east-2', aws_access_key_id: { from: 'env', key: 'KEY_ID' } },
        },
      },
    })
    expect(cfg.secrets).toEqual({
      sm: {
        source: 'aws-sm',
        config: { region: 'us-east-2', aws_access_key_id: { from: 'env', key: 'KEY_ID' } },
      },
    })
  })

  it('is absent by default', async () => {
    const cfg = loadWorkspaceConfig({ mounts: { '/': { vfs: 'ram' } } })
    expect(cfg.secrets).toBeUndefined()
    const args = await configToWorkspaceArgs(cfg)
    expect('secrets' in args.options).toBe(false)
  })

  it('passes the block through to the workspace options', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      secrets: { sm: { source: 'aws-sm', config: { region: 'us-east-2' } } },
    })
    const args = await configToWorkspaceArgs(cfg)
    expect(args.options.secrets).toEqual({
      sm: { source: 'aws-sm', config: { region: 'us-east-2' } },
    })
  })

  it('builds no source when no mount or CLI config names one', async () => {
    // Building a source reads its own bootstrap pointers, and a dotenv
    // file is I/O. With nothing to serve, a source whose file is
    // missing must not stop the workspace from being created: the
    // managed variables that do read it resolve at command time.
    const cfg = loadWorkspaceConfig({
      mounts: { '/': { vfs: 'ram' } },
      secrets: {
        sm: {
          source: 'aws-sm',
          config: { region: { from: 'dotenv', ref: '/no/such/file', key: 'R' } },
        },
      },
    })
    await expect(configToWorkspaceArgs(cfg)).resolves.toBeDefined()
  })

  it('builds the source when a mount config does name one', async () => {
    const cfg = loadWorkspaceConfig({
      mounts: {
        '/': { vfs: 'ram', config: { root: { from: 'sm', ref: 'r', key: 'K' } } },
      },
      secrets: {
        sm: {
          source: 'aws-sm',
          config: { region: { from: 'dotenv', ref: '/no/such/file', key: 'R' } },
        },
      },
    })
    await expect(configToWorkspaceArgs(cfg)).rejects.toThrow()
  })

  it('surfaces refusals as config errors naming the instance', () => {
    const base = { mounts: { '/': { vfs: 'ram' } } }
    expect(() =>
      loadWorkspaceConfig({
        ...base,
        secrets: { sm: { source: 'aws-sm', config: { region: { from: 'aws-sm', key: 'r' } } } },
      }),
    ).toThrow(/secrets\.sm.*needs no config of its own/s)
    expect(() => loadWorkspaceConfig({ ...base, secrets: { sm: { kind: 'aws-sm' } } })).toThrow(
      /secrets\.sm/,
    )
    expect(() => loadWorkspaceConfig({ ...base, secrets: { sm: 5 } })).toThrow(
      /secrets\.sm.*must be a mapping/,
    )
    expect(() => loadWorkspaceConfig({ ...base, secrets: 'nope' })).toThrow(/must be a mapping/)
  })
})

describe('a mount or CLI credential from the secrets plane', () => {
  it('resolves a mount pointer against a declared instance', async () => {
    process.env.CONFIG_LOADER_PROBE = 'xoxb-from-env'
    const args = await configToWorkspaceArgs(
      loadWorkspaceConfig({
        mounts: {
          '/slack': {
            vfs: 'slack',
            config: { token: { from: 'ambient', key: 'CONFIG_LOADER_PROBE' } },
          },
        },
        secrets: { ambient: { source: 'env' } },
      }),
    )
    const entry = args.mounts['/slack']
    expect(entry).toBeDefined()
    expect(JSON.stringify(entry?.vfs)).not.toContain('CONFIG_LOADER_PROBE')
  })

  it('resolves a CLI pointer against the same instances', async () => {
    // The sources reached mount construction and not `registrations`,
    // so the CLI's config model was handed the pointer itself.
    process.env.CONFIG_LOADER_CLI_PROBE = 'xoxb-for-the-cli'
    const args = await configToWorkspaceArgs(
      loadWorkspaceConfig({
        mounts: { '/data': { vfs: 'ram' } },
        tools: {
          sl: {
            source: { cli: 'slack' },
            machine: 'in_process',
            config: { token: { from: 'ambient', key: 'CONFIG_LOADER_CLI_PROBE' } },
          },
        },
        secrets: { ambient: { source: 'env' } },
      }),
    )
    expect(args.options.tools?.sl).toMatchObject({
      spec: cliSpecFor('slack'),
      config: { token: 'xoxb-for-the-cli' },
    })
  })

  it('resolves a pointer with no secrets block at all', async () => {
    process.env.CONFIG_LOADER_BARE_PROBE = 'xoxb-ambient'
    const args = await configToWorkspaceArgs(
      loadWorkspaceConfig({
        mounts: { '/data': { vfs: 'ram' } },
        tools: {
          sl: {
            source: { cli: 'slack' },
            machine: 'in_process',
            config: { token: { from: 'env', key: 'CONFIG_LOADER_BARE_PROBE' } },
          },
        },
      }),
    )
    expect(args.options.tools?.sl).toMatchObject({
      spec: cliSpecFor('slack'),
      config: { token: 'xoxb-ambient' },
    })
  })
})

describe('config interpolation', () => {
  it('keeps a __proto__ key through the walk', () => {
    // The copy walks the whole config, so keyed assignment would drop
    // a `__proto__` source instance or config field before anything
    // downstream saw it.
    const cfg = Object.fromEntries([
      ['__proto__', 'kept'],
      ['plain', 'v'],
    ])
    const out = interpolateEnv(cfg, {})
    expect(Object.hasOwn(out, '__proto__')).toBe(true)
    expect((out as Record<string, unknown>).__proto__).toBe('kept')
  })
})

it('loads global and profile command limits from config', async () => {
  const cfg = loadWorkspaceConfig({
    mounts: { '/data': { vfs: 'ram', mode: 'WRITE' } },
    command_limits: { head: { max_lines: 2 } },
    profiles: { research: { command_limits: { head: { max_lines: 4 } } } },
  })
  const args = await configToWorkspaceArgs(cfg)
  const ws = new Workspace(args.mounts, args.options)
  try {
    ws.createSession('research', { profile: 'research' })
    for (const [sessionId, expected] of [
      [undefined, '1\n2\n'],
      ['research', '1\n2\n3\n'],
    ] as const) {
      const result = await ws.shell(
        'seq 1 5 | head -n 3',
        sessionId === undefined ? {} : { sessionId },
      )
      expect(result.stdoutText).toBe(expected)
    }
  } finally {
    await ws.close()
  }
})

it.each([
  { command_limits: { head: { max_line: 2 } } },
  { command_limits: { '@line': { timeout_seconds: -1 } } },
  { command_limits: { '@line': { timeout_seconds: Infinity } } },
  { profiles: { research: { command_limits: { head: { max_line: 2 } } } } },
])('rejects bad command limit fields', (block) => {
  expect(() => loadWorkspaceConfig({ mounts: { '/data': { vfs: 'ram' } }, ...block })).toThrow()
})

// The workspace index is Redis at 73, so a mount that took any of it would
// show; the code entry point from `new Mount(vfs, { index })` on is tested in core.
describe('mount index block', () => {
  const REDIS_URL = 'redis://127.0.0.1:1/0'

  it.each([
    ['ram', { type: 'ram', ttl: 37 }, { type: 'ram', ttl: 37 }],
    [
      'redis',
      { type: 'redis', ttl: 41, url: REDIS_URL, key_prefix: 't:' },
      { type: 'redis', ttl: 41, url: REDIS_URL, keyPrefix: 't:' },
    ],
    ['replaces-whole', { type: 'ram' }, { type: 'ram' }],
    ['null', null, undefined],
  ])('becomes its mount index (%s)', async (_id, block, built) => {
    const args = await configToWorkspaceArgs(
      loadWorkspaceConfig({
        index: { type: 'redis', ttl: 73, key_prefix: 'w:' },
        mounts: { '/a': { vfs: 'ram', index: block }, '/b': { vfs: 'ram' } },
      }),
    )
    expect(args.mounts['/a']?.options.index).toEqual(built)
    expect(args.mounts['/b']?.options).not.toHaveProperty('index')
  })

  // The CLI posts the snake_case document the check returns and the daemon
  // loads it; camelizing the mount index in the check would send
  // `keyPrefix`, which the daemon refuses.
  it('posts the checked document unchanged', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mirage-mount-index-'))
    try {
      const file = join(root, 'w.yaml')
      writeFileSync(file, 'mounts:\n  /d: {vfs: ram, index: {type: redis, key_prefix: "t:"}}\n')
      const wire = checkWorkspaceConfigFile(file)
      expect((wire.mounts as Record<string, { index: unknown }>)['/d']?.index).toEqual({
        type: 'redis',
        key_prefix: 't:',
      })
      const args = await configToWorkspaceArgs(loadWorkspaceConfig(wire))
      expect((args.mounts['/d']?.options.index as RedisIndexConfig).keyPrefix).toBe('t:')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// Non-default neighbours fail an entry point that rebuilds the mount around the key.
describe('mount write block', () => {
  it.each([
    ['neither', undefined, undefined, WritePolicy.UNCONDITIONAL],
    ['workspace', 'conditional', undefined, WritePolicy.CONDITIONAL],
    ['block-overrides', 'conditional', 'unconditional', WritePolicy.UNCONDITIONAL],
    ['block', undefined, 'conditional', WritePolicy.CONDITIONAL],
  ] as const)('reaches its mount (%s)', async (_id, workspace, block, expected) => {
    const a: Record<string, unknown> = {
      vfs: 's3',
      config: { bucket: 'b' },
      mode: 'write',
      read: 'fresh',
      ttl: 45,
      index: { type: 'ram', ttl: 37 },
    }
    if (block !== undefined) a.write = block
    const doc: Record<string, unknown> = {
      mounts: { '/a': a, '/b': { vfs: 'ram', write: 'unconditional' } },
    }
    if (workspace !== undefined) doc.write = workspace
    const { mounts } = await configToWorkspaceArgs(loadWorkspaceConfig(doc))
    const options = mounts['/a']?.options
    expect(options?.write).toBe(expected)
    expect(options?.mode).toBe(MountMode.WRITE)
    expect(options?.read).toEqual({ policy: ReadPolicy.FRESH, ttl: 45 })
    expect(options?.index).toEqual({ type: 'ram', ttl: 37 })
    expect(mounts['/b']?.options.write).toBe(WritePolicy.UNCONDITIONAL)
  })
})

describe('workspace I/O config', () => {
  it('passes the buffer limit from YAML to the workspace', async () => {
    const cfg = loadWorkspaceConfig({ mounts: {}, io: { buffer_bytes: 262144 } })
    const args = await configToWorkspaceArgs(cfg)
    const ws = new Workspace(args.mounts, args.options)
    try {
      expect(ws.io.bufferBytes).toBe(262144)
      expect(ws.registry.io).toBe(ws.io)
    } finally {
      await ws.close()
    }
  })

  it.each([
    null,
    [],
    { buffer_bytes: true },
    { buffer_bytes: '65536' },
    { buffer_bytes: 16383 },
    { buffer_bytes: 2 ** 53 },
    { bufferBytes: 262144 },
  ])('rejects invalid block %j', (io) => {
    expect(() => loadWorkspaceConfig({ mounts: {}, io })).toThrow()
  })
})

// Mirrors test_loader.py's mcp entries; the fixture is outside rootDir, so it is imported by URL.
describe('MCP sources', () => {
  interface Fixture {
    TOKEN: string
    servedMcp: () => Promise<{ url: string; requests: unknown[]; close: () => Promise<void> }>
  }
  const FIXTURE = pathToFileURL(
    resolve(fileURLToPath(import.meta.url), '../../../core/tests/fixtures/mcp_server.ts'),
  ).href

  it('an MCP source builds from its server with an env token', async () => {
    const { TOKEN, servedMcp } = (await import(FIXTURE)) as Fixture
    vi.stubEnv('FX_TOKEN', TOKEN)
    const fake = await servedMcp()
    try {
      const token = { from: 'env', key: 'FX_TOKEN' }
      const cfg = loadWorkspaceConfig(
        {
          mounts: {},
          tools: {
            fx: {
              source: { mcp: fake.url },
              interfaces: { cli: true, mcp: false },
              config: { auth: { type: 'bearer', token } },
            },
          },
        },
        { FX_TOKEN: TOKEN },
      )
      const args = await configToWorkspaceArgs(cfg)
      expect(args.options.tools?.fx?.spec).toHaveProperty('tools')
      const ws = new Workspace(args.mounts, args.options)
      try {
        expect(ws.clis().get('fx')?.mcp).toBe(false)
        expect(ws.tools.mcp.has('list_items')).toBe(false)
        const result = await ws.shell('fx list-items')
        expect([result.exitCode, result.stdoutText]).toEqual([0, 'apple\nbanana\n'])
      } finally {
        await ws.close()
      }
    } finally {
      vi.unstubAllEnvs()
      await fake.close()
    }
  })

  it('an MCP source discovers native tools without a shell command', async () => {
    const { TOKEN, servedMcp } = (await import(FIXTURE)) as Fixture
    vi.stubEnv('FX_TOKEN', TOKEN)
    const fake = await servedMcp()
    try {
      const token = { from: 'env', key: 'FX_TOKEN' }
      const server = { source: { mcp: fake.url }, config: { auth: { type: 'bearer', token } } }
      const cfg = loadWorkspaceConfig({ mounts: {}, tools: { fruit: server } })
      const args = await configToWorkspaceArgs(cfg)
      const ws = new Workspace(args.mounts, args.options)
      try {
        const session = await ws.session('agent')
        expect(ws.clis().has('fruit')).toBe(false)
        expect((await session.shell('fruit list-items')).exitCode).toBe(127)
        expect(session.toolFunctions('code').has('list_items')).toBe(true)
        const tool = session.tools.mcp.get('list_items')
        expect((await tool?.execute({}))?.content[0]?.text).toBe('apple\nbanana')
      } finally {
        await ws.close()
      }
    } finally {
      vi.unstubAllEnvs()
      await fake.close()
    }
  })

  it('an MCP source can add a CLI and limit each source', async () => {
    const { TOKEN, servedMcp } = (await import(FIXTURE)) as Fixture
    const fake = await servedMcp()
    try {
      const server = {
        source: { mcp: fake.url },
        config: { auth: { type: 'bearer', token: TOKEN } },
      }
      const cfg = loadWorkspaceConfig({
        mounts: {},
        tools: {
          fruit: { ...server, interfaces: { code_mode: false } },
          store: { ...server, interfaces: { cli: 'fx', mcp: false } },
        },
      })
      const args = await configToWorkspaceArgs(cfg)
      const ws = new Workspace(args.mounts, args.options)
      try {
        const session = await ws.session('agent')
        expect([...ws.clis().keys()]).toEqual(['fx'])
        expect(ws.clis().get('fx')?.cli.source).toMatchObject({ server: 'store' })
        expect((await session.shell('fx list-items')).stdoutText).toBe('apple\nbanana\n')
        const native = 'mcp__fruit__list_items'
        const alias = 'mcp__store__list_items'
        const tools = session.tools.mcp
        const functions = session.toolFunctions('code')
        expect(tools.has(native)).toBe(true)
        expect(tools.has(alias)).toBe(false)
        expect(functions.has(alias)).toBe(true)
        expect(functions.has(native)).toBe(false)
      } finally {
        await ws.close()
      }
    } finally {
      await fake.close()
    }
  })

  it.each(['flags', 'code_mode', 'mcp', 'auth', 'codeMode'])(
    'an MCP source rejects invalid %s before discovery',
    (key) => {
      const part = ['auth', 'flags'].includes(key) ? 'config' : 'interfaces'
      const server = { source: { mcp: 'http://x/mcp' }, [part]: { [key]: 'false' } }
      expect(() => loadWorkspaceConfig({ mounts: {}, tools: { fx: server } })).toThrow(key)
    },
  )

  it('an MCP source rejects a CLI name already in use', () => {
    expect(() =>
      loadWorkspaceConfig({
        mounts: {},
        tools: {
          git: { source: { cli: 'git' } },
          fx: { source: { mcp: 'http://x/mcp' }, interfaces: { cli: 'git' } },
        },
      }),
    ).toThrow(/duplicate registration name/)
  })

  it('live discovery uses workspace secrets and network', async () => {
    const { TOKEN, servedMcp } = (await import(FIXTURE)) as Fixture
    vi.stubEnv('FX_TOKEN', TOKEN)
    const fake = await servedMcp()
    try {
      const secrets = { team: { source: 'env', config: {} } }
      const token = { from: 'team', key: 'FX_TOKEN' }
      const tools = {
        fx: { source: { mcp: fake.url }, config: { auth: { type: 'bearer', token } } },
      }
      const discover = (network: boolean) =>
        buildToolEntries(tools, new Map(), secrets, network, HOST)
      await expect(discover(false)).rejects.toThrow(/cannot list/)
      await expect(runWithNetwork(networkRule(false), () => discover(true))).rejects.toThrow(
        /cannot list/,
      )
      expect(fake.requests).toEqual([])
      const entries = await discover(true)
      expect(entries.fx?.spec).toHaveProperty('tools')
      expect(tools.fx.config.auth.token).toEqual(token)
    } finally {
      vi.unstubAllEnvs()
      await fake.close()
    }
  })

  it('an MCP source obeys the workspace network during discovery', async () => {
    const { TOKEN, servedMcp } = (await import(FIXTURE)) as Fixture
    const fake = await servedMcp()
    try {
      const server = {
        source: { mcp: fake.url },
        config: { auth: { type: 'bearer', token: TOKEN } },
      }
      const cfg = loadWorkspaceConfig({
        mounts: {},
        network: false,
        tools: { fx: server },
      })
      await expect(configToWorkspaceArgs(cfg)).rejects.toThrow(/^tools\.fx: cannot list/)
      expect(fake.requests).toEqual([])
    } finally {
      await fake.close()
    }
  })

  it('an MCP source lists its server only where its network lets it', async () => {
    const { TOKEN, servedMcp } = (await import(FIXTURE)) as Fixture
    const fake = await servedMcp()
    try {
      const cfg = loadWorkspaceConfig({
        mounts: {},
        network: false,
        tools: {
          fx: {
            source: { mcp: fake.url },
            interfaces: { cli: true, mcp: false },
            config: { auth: { type: 'bearer', token: TOKEN } },
          },
        },
      })
      await expect(configToWorkspaceArgs(cfg)).rejects.toThrow(/cannot list/)
      expect(fake.requests).toEqual([])
    } finally {
      await fake.close()
    }
  })
})

// Mirrors test_loader.py's graphql entries.
/** A GraphQL tool in a workspace with no network, as it is built. */
function closedGraphQL(source: string, config: Record<string, unknown> = {}) {
  return configToWorkspaceArgs(
    loadWorkspaceConfig({
      mounts: {},
      network: false,
      tools: { work: { source: { graphql: source }, config } },
    }),
  )
}

describe('a GraphQL source', () => {
  interface Fixture {
    servedGraphQL: () => Promise<{
      url: string
      requests: unknown[]
      close: () => Promise<void>
    }>
  }
  const FIXTURE = pathToFileURL(
    resolve(fileURLToPath(import.meta.url), '../../../core/tests/fixtures/graphql_server.ts'),
  ).href
  const FIND = 'query Find($filter: IssueFilter) { issues(filter: $filter) { nodes { id } } }'

  it('reads what its endpoint has, or a document typed by it', async () => {
    const { servedGraphQL } = (await import(FIXTURE)) as Fixture
    const fake = await servedGraphQL()
    const url = `${fake.url}/graphql`
    try {
      const cfg = loadWorkspaceConfig({
        mounts: {},
        tools: {
          work: { source: { graphql: url }, config: { operations: ['version'] } },
          finds: { source: { graphql: FIND }, config: { base_url: url } },
        },
      })
      const args = await configToWorkspaceArgs(cfg)
      expect(args.options.tools?.work?.config).toMatchObject({ base_url: url })
      const ws = new Workspace(args.mounts, args.options)
      try {
        expect((await ws.shell('work version')).stdoutText).toBe('{"version":"7"}\n')
        const bad = await ws.shell('finds find --filter \'{"state":"GONE"}\'')
        expect(bad.exitCode).toBe(1)
        const found = await ws.shell('finds find --filter \'{"state":"DONE"}\'')
        expect(found.stdoutText).toBe('{"issues":{"nodes":[{"id":"i2"}]}}\n')
      } finally {
        await ws.close()
      }
    } finally {
      await fake.close()
    }
  })

  it('reads its schema only where its network lets it', async () => {
    const { servedGraphQL } = (await import(FIXTURE)) as Fixture
    const fake = await servedGraphQL()
    const url = `${fake.url}/graphql`
    try {
      await expect(closedGraphQL(url)).rejects.toThrow(/^tools\.work: cannot read the schema/)
      const args = await closedGraphQL(FIND, { base_url: url })
      expect(args.options.tools?.work?.spec).toMatchObject({
        document: FIND,
        operations: [{ operationId: 'Find', inputSchema: { properties: { filter: {} } } }],
      })
      expect(fake.requests).toEqual([])
    } finally {
      await fake.close()
    }
  })
})

// Mirrors test_loader.py's openapi entries.
function block(config: Record<string, unknown>): Record<string, unknown> {
  const { spec, ...settings } = config
  return { mounts: {}, tools: { items: { source: { openapi: spec }, config: settings } } }
}

describe('an OpenAPI source', () => {
  interface Fixture {
    SPEC: Record<string, unknown>
    servedOpenapi: () => Promise<{
      url: string
      specUrl: string
      specAuth: unknown[]
      close: () => Promise<void>
    }>
  }
  const FIXTURE = pathToFileURL(
    resolve(fileURLToPath(import.meta.url), '../../../core/tests/fixtures/openapi_server.ts'),
  ).href

  it('builds from its URL', async () => {
    const { servedOpenapi } = (await import(FIXTURE)) as Fixture
    const fake = await servedOpenapi()
    try {
      const cfg = loadWorkspaceConfig(block({ spec: fake.specUrl, base_url: fake.url }))
      const args = await configToWorkspaceArgs(cfg)
      expect(args.options.tools?.items?.spec).toHaveProperty('operations')
      const ws = new Workspace(args.mounts, args.options)
      try {
        const result = await ws.shell('items list-items --limit 1')
        expect(result.exitCode).toBe(0)
        expect((JSON.parse(result.stdoutText) as { query: unknown }).query).toBe('limit=1')
      } finally {
        await ws.close()
      }
    } finally {
      await fake.close()
    }
  })

  it('reads a spec path', async () => {
    const { SPEC, servedOpenapi } = (await import(FIXTURE)) as Fixture
    const dir = mkdtempSync(join(tmpdir(), 'openapi-'))
    const spec = join(dir, 'items.json')
    writeFileSync(spec, JSON.stringify({ ...SPEC, info: { title: 'Ítems — ü', version: '1' } }))
    const fake = await servedOpenapi()
    try {
      const cfg = loadWorkspaceConfig(block({ spec, base_url: fake.url }))
      const args = await configToWorkspaceArgs(cfg)
      const ws = new Workspace(args.mounts, args.options)
      try {
        expect((await ws.shell('items list-items')).exitCode).toBe(0)
        expect((await ws.shell('items --help')).stdoutText).toContain('Ítems — ü')
        expect(fake.specAuth).toEqual([])
      } finally {
        await ws.close()
      }
    } finally {
      await fake.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('names an entry with too many operations, and its tags', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openapi-'))
    const spec = join(dir, 'big.json')
    const paths = Object.fromEntries(
      Array.from({ length: 1025 }, (_, i) => [`/p${String(i)}`, { get: { tags: ['all'] } }]),
    )
    writeFileSync(spec, JSON.stringify({ openapi: '3.1.0', paths }))
    const cfg = loadWorkspaceConfig(block({ spec, base_url: 'http://x' }))
    await expect(configToWorkspaceArgs(cfg)).rejects.toMatchObject({
      name: 'OpenAPISpecError',
      message:
        'tools.items: more than 1024 operations selected; narrow them with tags or operations. Tags: all (1025)',
    })
    rmSync(dir, { recursive: true, force: true })
  })

  it('reads a spec path written in YAML', async () => {
    const { SPEC, servedOpenapi } = (await import(FIXTURE)) as Fixture
    const dir = mkdtempSync(join(tmpdir(), 'openapi-'))
    const spec = join(dir, 'items.yaml')
    writeFileSync(spec, dumpYaml(SPEC))
    const fake = await servedOpenapi()
    try {
      const cfg = loadWorkspaceConfig(block({ spec, base_url: fake.url }))
      const args = await configToWorkspaceArgs(cfg)
      const ws = new Workspace(args.mounts, args.options)
      try {
        expect((await ws.shell('items list-items')).exitCode).toBe(0)
      } finally {
        await ws.close()
      }
    } finally {
      await fake.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads its spec only where its network lets it', async () => {
    const { servedOpenapi } = (await import(FIXTURE)) as Fixture
    const fake = await servedOpenapi()
    try {
      const cfg = loadWorkspaceConfig({
        ...block({ spec: fake.specUrl, base_url: fake.url }),
        network: false,
      })
      await expect(configToWorkspaceArgs(cfg)).rejects.toThrow(
        /^tools\.items: cannot read the spec/,
      )
      expect(fake.specAuth).toEqual([])
    } finally {
      await fake.close()
    }
  })
})
