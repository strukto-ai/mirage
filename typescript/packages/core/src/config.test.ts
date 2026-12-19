import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { strictObject } from 'zod'
import { LocalMachine, STDIO_SERVER } from '../tests/fixtures/mcp_stdio.ts'
import type { MCPSource } from './commands/cli/mcp/types.ts'
import {
  buildToolEntries,
  checkWorkspaceConfig,
  configToWorkspaceArgs,
  loadWorkspaceConfig,
  machineTools,
} from './config.ts'
import type { ConfigHost } from './config.ts'
import { E2BMachine } from './machine/e2b/handle.ts'
import { checkMountSync } from './machine/sync/config.ts'
import type { MountSyncInput } from './machine/sync/types.ts'
import { registerSecrets } from './secrets/registry.ts'
import type { MachineVFS } from './vfs/machine/machine.ts'
import { buildVfs } from './vfs/registry.ts'
import { RAMVFS } from './vfs/ram/ram.ts'
import { Mount } from './workspace/mount/spec.ts'
import { validateSyncProfile } from './machine/sync/validation.ts'
import { SessionProfile } from './policy/profile.ts'
import { SqlVFS } from './vfs/sql/sql.ts'
import { Workspace } from './workspace/workspace/workspace.ts'

it.each(['.', '..', 'a/b'])('rejects source name %s that cannot be removed by path', (name) => {
  const tools = { [name]: { source: { cli: 'git' }, interfaces: { cli: 'vcs' } } }
  expect(() => loadWorkspaceConfig({ mounts: {}, tools })).toThrow('invalid tool source name')
})

it.each([
  { source: { cli: 'git' }, interfaces: { cli: false, code_mode: false } },
  { source: { mcp: 'https://example.test/mcp' }, interfaces: { mcp: false, code_mode: false } },
  { source: { program: 'reports' }, machine: 'box', interfaces: { cli: false } },
])('checks tool interfaces before discovery for $source', async (tool) => {
  const tools = { hidden: tool }
  expect(() => loadWorkspaceConfig({ mounts: {}, tools })).toThrow('enable at least one')
  const ws = new Workspace({})
  try {
    await expect(ws.addTools(tools)).rejects.toThrow('enable at least one')
  } finally {
    await ws.close()
  }
})

describe('workspace max_body_bytes', () => {
  it.each([
    [1024, 1024],
    ['1MB', 1048576],
    [null, 67108864],
  ] as const)('passes %s through the config and constructor', async (value, expected) => {
    const config = loadWorkspaceConfig({ mounts: {}, max_body_bytes: value })
    const ws = new Workspace({}, { maxBodyBytes: config.maxBodyBytes ?? null })
    try {
      expect(ws.registry.bodyLimit).toBe(expected)
    } finally {
      await ws.close()
    }
  })
  it.each([-1, 'lots', '-1MB'])('rejects invalid size %s', (value) => {
    expect(() => loadWorkspaceConfig({ mounts: {}, max_body_bytes: value })).toThrow(
      /max_body_bytes/,
    )
  })
  it('still rejects unknown sibling keys', () => {
    expect(() =>
      loadWorkspaceConfig({ mounts: {}, max_body_bytes: 10, max_body_byte: 10 }),
    ).toThrow(/max_body_byte/)
  })
})

describe('@<machine>', () => {
  it('names a machine the document defines, wherever it sits', () => {
    const machines = { gpu: { provider: 'docker', container: 'c' } }
    const config = loadWorkspaceConfig({ mounts: { '/tmp': '@gpu' }, machines })
    expect(config.mounts['/tmp']?.config).toEqual({ root: '/tmp', machines: ['gpu'] })
    expect(() => loadWorkspaceConfig({ mounts: { '/tmp': '@cpu' }, machines })).toThrow(
      "no machine 'cpu' (machines: 'gpu')",
    )
    expect(() =>
      loadWorkspaceConfig({
        mounts: { '/tmp': { vfs: 'machine', config: { root: '/tmp', default_machine: 'cpu' } } },
        machines,
      }),
    ).toThrow("no machine 'cpu'")
  })

  it('sends the user’s machine shorthand on the wire', () => {
    const source = {
      mounts: { '/tmp': '@gpu' },
      machines: { gpu: { provider: 'docker', container: 'c' } },
    }
    const checked = checkWorkspaceConfig(source)
    expect(checked).toEqual(source)
    expect(loadWorkspaceConfig(checked).mounts['/tmp']?.config?.machines).toEqual(['gpu'])
  })

  it.each([{ selected: 'gpu' }, { selected: [1] }])(
    'rejects an invalid list of selected machines',
    ({ selected }) => {
      const machines = { gpu: { provider: 'docker', container: 'c' } }
      expect(() =>
        loadWorkspaceConfig({
          mounts: { '/tmp': { vfs: 'machine', config: { machines: selected } } },
          machines,
        }),
      ).toThrow('machines must be a list of machine names')
    },
  )

  it("is that machine's files at its own path", async () => {
    const config = loadWorkspaceConfig({
      mounts: { '/tmp/': '@gpu', '/data': { vfs: 'ram' } },
    })
    const block = config.mounts['/tmp/']
    expect([block?.vfs, block?.config]).toEqual(['machine', { root: '/tmp', machines: ['gpu'] }])
    const vfs = (await buildVfs(block?.vfs ?? '', block?.config ?? {})) as MachineVFS
    expect([vfs.name, vfs.config.root, vfs.config.machines]).toEqual(['machine', '/tmp', ['gpu']])
  })
})

describe('profile mounts keys', () => {
  it.each(['/data/keep', '/data/*/sub'])('refuses %s inside a mount at the loader', (key) => {
    expect(() =>
      loadWorkspaceConfig({
        mounts: { '/data': { vfs: 'ram' } },
        profiles: { agent: { mounts: { [key]: { commands: { rm: 'deny' } } } } },
      }),
    ).toThrow(`profile agent: mounts key ${key} is not a mount`)
  })

  it('counts the program view as a mount', () => {
    loadWorkspaceConfig({
      mounts: { '/usr': { vfs: 'ram' } },
      profiles: { agent: { mounts: { '/usr/bin': { mode: 'read' } } } },
    })
    expect(() =>
      loadWorkspaceConfig({
        mounts: { '/usr': { vfs: 'ram' } },
        profiles: { agent: { mounts: { '/usr/bin/private': { mode: 'read' } } } },
      }),
    ).toThrow('profile agent: mounts key /usr/bin/private is not a mount')
  })

  it.each(['/usr/bin/private', '/dev/x', '/.bash_history/private'])(
    'refuses %s inside a built-in mount',
    (key) => {
      expect(() =>
        loadWorkspaceConfig({
          mounts: { '/data': { vfs: 'ram' } },
          profiles: { agent: { mounts: { [key]: { mode: 'read' } } } },
        }),
      ).toThrow(`profile agent: mounts key ${key} is not a mount`)
    },
  )

  it('loads a key that is a mount or under none', () => {
    loadWorkspaceConfig({
      mounts: { '/data': { vfs: 'ram' }, '/data/keep': { vfs: 'ram' } },
      profiles: {
        agent: { mounts: { '/data/keep': { mode: 'read' }, '/later/x': { mode: 'read' } } },
      },
    })
  })
})

describe('mount sync', () => {
  const sql = { vfs: 'sql', config: { path: 'workspace.db' }, sync: 'lifecycle' }

  const hostFor = (location: string, close: () => Promise<void>): ConfigHost => ({
    buildVfs: () =>
      Promise.resolve(
        new SqlVFS(
          {
            location,
            dialect: 'sqlite',
            exclusive: true,
            query: () => Promise.resolve([]),
            batch: () => Promise.resolve(),
            close,
          },
          { ownsDriver: true },
        ),
      ),
    buildStateStore: () => undefined,
    readScript: () => '',
    loadRef: () => Promise.resolve(undefined),
    watchNetwork: () => undefined,
    releaseNetwork: () => Promise.resolve(),
  })

  it('keeps the wire spelling and attaches normalized metadata to the built mount', async () => {
    const sync: MountSyncInput = { mode: 'command', exclude: ['data/raw/**'] }
    const source = { mounts: { '/workspace': { ...sql, sync } } }
    expect(checkWorkspaceConfig(source, null)).toEqual(source)
    const config = loadWorkspaceConfig(source, null)
    const args = await configToWorkspaceArgs(
      config,
      hostFor('workspace.db', () => Promise.resolve()),
    )
    const mount = args.mounts['/workspace']
    expect(mount?.options.sync).toEqual({ ...sync, include: [] })
    await mount?.vfs.close()
  })

  it.each([null, { path: '' }, { path: ':memory:' }, { path: 'file:store?mode=memory' }])(
    'refuses SQLite storage without a durable path or driver (%j)',
    (config) => {
      expect(() => loadWorkspaceConfig({ mounts: { '/workspace': { ...sql, config } } })).toThrow(
        "mount '/workspace': sync requires persistent SQL storage",
      )
    },
  )

  it('validates the selected SQL driver before returning the mount', async () => {
    const config = loadWorkspaceConfig({
      mounts: { '/workspace': { vfs: 'sql', sync: 'command' } },
    })
    let closed = false
    const host = hostFor(':memory:#1', () => {
      closed = true
      return Promise.reject(new Error('close failed'))
    })
    await expect(configToWorkspaceArgs(config, host)).rejects.toThrow(/persistent SQL storage/)
    expect(closed).toBe(true)

    const args = await configToWorkspaceArgs(
      config,
      hostFor('workspace.db', () => Promise.resolve()),
    )
    const ws = new Workspace(args.mounts, args.options)
    try {
      expect(ws.mount('/workspace').sync?.mode).toBe('command')
    } finally {
      await ws.close()
    }
  })

  it.each(['ram', 'disk', 'machine', 'gdrive', 's3'])('refuses sync on %s', (vfs) => {
    expect(() => loadWorkspaceConfig({ mounts: { '/workspace': { ...sql, vfs } } })).toThrow(
      'sync requires vfs: sql',
    )
  })

  it.each([
    ['/workspace/', '/workspace'],
    ['/workspace', '/workspace/sub'],
  ])('refuses overlapping synced mounts %s and %s', (a, b) => {
    expect(() => loadWorkspaceConfig({ mounts: { [a]: sql, [b]: sql } })).toThrow(/overlap/)
  })

  it('allows siblings and machines with live Mirage mounts', () => {
    const mounts = { '/work': sql, '/workspace': sql }
    const machines = { cli: { provider: 'ssh', host: 'remote', mount_type: 'both' } }
    expect(() => loadWorkspaceConfig({ mounts, machines })).not.toThrow()
    expect(() =>
      loadWorkspaceConfig({ mounts, machines: { cli: { ...machines.cli, mount_type: 'own' } } }),
    ).toThrow('mount_type own is incompatible with synced mounts')
  })

  it('refuses a machine whose resolved mount type is own', async () => {
    registerSecrets('sync-test', strictObject({}), () =>
      Promise.resolve({ fields: { mode: 'own' } }),
    )
    const config = loadWorkspaceConfig({
      mounts: { '/workspace': sql },
      machines: {
        box: { provider: 'e2b', mount_type: { from: 'sync-test', key: 'mode' } },
      },
    })
    const host = hostFor('workspace.db', () => Promise.resolve())
    await expect(configToWorkspaceArgs(config, host)).rejects.toThrow(
      "machine 'box': mount_type *** is incompatible with synced mounts",
    )
  })

  it.each([
    ['mounts', '/', 'read', false],
    ['mounts', '/work/child', 'write', false],
    ['mounts', '/other[1]', 'read', false],
    ['mounts', '/work/', 'read', true],
    ['mounts', '/work', 'exec', false],
    ['show', '/', 'read', true],
    ['show', '/work/child', 'write', true],
    ['show', '/work-sibling', 'read', false],
    ['show', '/work', 'exec', false],
  ])('checks the scope of %s %s mode %s', (kind, path, mode, blocked) => {
    const doc = { [path]: mode }
    const profile = SessionProfile(kind === 'mounts' ? { mounts: doc } : { paths: { show: doc } })
    const check = () => {
      validateSyncProfile('cap', profile, ['/work'])
    }
    if (blocked) {
      expect(check).toThrow('mode cap is incompatible with synced mount')
    } else {
      expect(check).not.toThrow()
    }
  })

  const hook = [{ script: 'policy.py' }]
  it.each([
    [{ paths: { hide: ['/parent'] } }, 'hide'],
    [{ paths: { hide: ['/parent/workspace/private'] } }, 'hide'],
    [{ paths: { hide: ['*.pem'] } }, 'hide'],
    [{ mounts: { '/parent/workspace': { paths: { hide: ['*.pem'] } } } }, 'hide'],
    [{ mounts: { '/parent/workspace/': 'read' } }, 'mode cap'],
    [{ paths: { show: { '/parent/workspace/private': 'read' } } }, 'mode cap'],
    [{ policy: { pre_vfs: hook } }, 'pre_vfs'],
    [{ policy: { post_vfs: hook } }, 'post_vfs'],
  ])('refuses profiles that restrict paths on a sync mount (%j)', (agent, effect) => {
    expect(() =>
      loadWorkspaceConfig({
        mounts: { '/parent/workspace': sql },
        profiles: { agent },
      }),
    ).toThrow(`profile 'agent': ${effect} is incompatible with synced mount '/parent/workspace'`)
  })

  it('allows disjoint path restrictions, visibility-only shows, and command policies', () => {
    const agent = {
      paths: { show: ['/workspace/public'], hide: ['/workspace-other/**'] },
      mounts: { '/data': { mode: 'read', paths: { hide: ['*.pem'] } } },
      policy: { pre_vfs: [], pre_command: hook },
    }
    expect(() =>
      loadWorkspaceConfig({
        mounts: { '/data': { vfs: 'ram' }, '/workspace': sql },
        profiles: { agent },
      }),
    ).not.toThrow()
  })
  it.each(['mirage', 'both', 'ssh', 'own', undefined])(
    'validates mount_type %s for never with a covering machine root',
    (mount_type) => {
      const load = () =>
        loadWorkspaceConfig({
          mounts: { '/': '@e2b', '/work': { ...sql, sync: { mode: 'never' } } },
          machines: { e2b: { provider: 'e2b', mount_type } },
        })
      if (mount_type === 'mirage' || mount_type === 'both') {
        expect(load().mounts['/work']?.sync).toEqual(checkMountSync('never'))
      } else {
        expect(load).toThrow('sync: never requires mount_type mirage or both')
      }
    },
  )

  it('validates programmatic mounts and named profiles', async () => {
    const sync = 'never'
    const profile = { paths: { hide: ['/work/private'] } }
    const [persistent, memory] = await Promise.all(
      ['workspace.db', ':memory:#1'].map((location) =>
        hostFor(location, () => Promise.resolve()).buildVfs('sql', {}),
      ),
    )
    if (persistent === undefined || memory === undefined) throw new Error('Expected SQL VFSs')
    const mounts = { '/work': new Mount(persistent, { sync }) }
    try {
      expect(() => new Workspace({ '/work': new Mount(new RAMVFS(), { sync }) })).toThrow(
        'sync requires vfs: sql',
      )
      expect(() => new Workspace({ '/work': new Mount(memory, { sync }) })).toThrow(
        'sync requires persistent SQL storage',
      )
      expect(() => new Workspace({ ...mounts, '/work/child': new RAMVFS() })).toThrow(/overlaps/)
      expect(
        () =>
          new Workspace(mounts, {
            machines: { box: new E2BMachine('box', { mountType: 'ssh' }) },
          }),
      ).toThrow('sync: never requires mount_type mirage or both')
      expect(() => new Workspace(mounts, { profiles: { guard: profile } })).toThrow(
        'hide is incompatible with synced mount',
      )
      const ws = new Workspace(mounts, { profiles: { guard: {} } })
      try {
        expect(() => {
          ws.setProfile('guard', profile)
        }).toThrow('hide is incompatible with synced mount')
        expect(ws.profiles.guard).toEqual({})
      } finally {
        await ws.close()
      }
    } finally {
      await memory.close()
    }
  })
})

interface SharedSyncCase {
  id: string
  document: Record<string, unknown>
  accepted?: Record<string, string | null>
  refused?: string
}

const sharedSyncCases = JSON.parse(
  readFileSync(new URL('../../../../integ/config/mount-sync.json', import.meta.url), 'utf8'),
) as SharedSyncCase[]

it.each(sharedSyncCases)('shared sync contract: $id', ({ document, accepted, refused }) => {
  if (refused !== undefined) {
    expect(() => loadWorkspaceConfig(document, null)).toThrow(refused)
    return
  }
  expect(checkWorkspaceConfig(document, null)).toEqual(document)
  const cfg = loadWorkspaceConfig(document, null)
  expect(
    Object.fromEntries(
      Object.entries(cfg.mounts).map(([prefix, block]) => [prefix, block.sync?.mode ?? null]),
    ),
  ).toEqual(accepted)
})

it('rejects dynamic mounts nested around a canonical synced root', async () => {
  const vfs = new SqlVFS({
    location: 'workspace.db',
    dialect: 'sqlite',
    exclusive: true,
    query: () => Promise.resolve([]),
    batch: () => Promise.resolve(),
    close: () => Promise.resolve(),
  })
  const ws = new Workspace({ '/work/nested': new Mount(vfs, { sync: 'never' }) })
  try {
    for (const prefix of ['/work', '/work//nested/child']) {
      expect(() => ws.addMount(prefix, new RAMVFS())).toThrow('overlaps synced mount')
    }
    expect(ws.addMount('/work/nested-sibling', new RAMVFS()).sync).toBeNull()
  } finally {
    await ws.close()
  }
})

describe('an MCP server a machine runs', () => {
  it('is left for the workspace to list on its own machine', async () => {
    const config = loadWorkspaceConfig({
      mounts: {},
      machines: { box: { provider: 'e2b' } },
      tools: { local: { source: { mcp: STDIO_SERVER }, machine: 'box' } },
    })
    const host: ConfigHost = {
      buildVfs: () => Promise.reject(new Error('no mounts')),
      buildStateStore: () => undefined,
      readScript: () => '',
      loadRef: () => Promise.resolve(undefined),
      watchNetwork: () => undefined,
      releaseNetwork: () => Promise.resolve(),
    }
    const { options } = await configToWorkspaceArgs(config, host)
    expect(options.tools).toEqual({})
    expect(machineTools(config)).toEqual({ local: config.tools?.local })
  })

  it('is listed on the machine it names', async () => {
    const machine = new LocalMachine()
    const entries = await buildToolEntries(
      { local: { source: { mcp: STDIO_SERVER }, machine: 'box' } },
      new Map([['box', machine]]),
      {},
      false,
    )
    const { spec: source, config: settings } = entries.local ?? {}
    expect((source as MCPSource).tools.map((tool) => tool.name)).toEqual(['shout'])
    expect(settings).toEqual({ ...STDIO_SERVER, machine: 'box' })
    expect(machine.commands).toHaveLength(1)
  })

  it('takes its cwd from the source and its env from config', async () => {
    const entries = await buildToolEntries(
      {
        local: {
          source: { mcp: { ...STDIO_SERVER, cwd: '/' } },
          machine: 'box',
          config: { env: { TOKEN: 't' } },
        },
      },
      new Map([['box', new LocalMachine()]]),
      {},
      false,
    )
    expect(entries.local?.config).toEqual({
      ...STDIO_SERVER,
      cwd: '/',
      env: { TOKEN: 't' },
      machine: 'box',
    })
  })

  it.each([
    [{ mcp: { command: 'server', cwd: 1 } }, {}, 'cwd must be a string'],
    [{ mcp: { command: 'server', env: {} } }, {}, 'only command, args and cwd'],
    [{ mcp: { command: 'server' } }, { env: 'TOKEN=t' }, 'env must be a mapping'],
    [{ mcp: { command: 'server' } }, { auth: {} }, 'only env in config'],
  ])('refuses source %j with config %j', async (source, config, message) => {
    await expect(
      buildToolEntries(
        { local: { source, machine: 'box', config } },
        new Map([['box', new LocalMachine()]]),
        {},
        false,
      ),
    ).rejects.toThrow(message)
  })
})
