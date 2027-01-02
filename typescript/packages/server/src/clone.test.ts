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
import { buildCli } from '@struktoai/mirage-core/commands/cli/graphql/build'
import { buildSource } from '@struktoai/mirage-core/core/graphql/spec'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { Limit, MountMode } from '@struktoai/mirage-core/types'
import { ManualClock } from '@struktoai/mirage-core/utils/clock'
import { GoogleDriveVFS } from '@struktoai/mirage-core/vfs/gdrive/gdrive'
import { Workspace, buildVfs, type SlackVFS } from '@struktoai/mirage-node'
import * as z from '@struktoai/mirage-core/zod'
import type { SecretEntries } from '@struktoai/mirage-core/secrets/config'
import { registerSecrets } from '@struktoai/mirage-core/secrets/registry'
import {
  buildOverrideMounts,
  cloneWorkspaceWithOverride,
  overrideTools,
  overrideSystemTime,
} from './clone.ts'
import type { OverrideShape } from './clone.ts'
import type { ServerHost } from './routes.ts'
import { Mount } from '@struktoai/mirage-core/workspace/mount/spec'
import { toStateDict } from '@struktoai/mirage-core/workspace/snapshot/state'
import type { WorkspaceStateDict } from '@struktoai/mirage-core/workspace/snapshot/types'
import { ALL_COMMANDS } from '@struktoai/mirage-core/policy/constants'

const AccountConfig = z.strictObject({ account: z.string().default('default') })
type AccountConfig = z.infer<typeof AccountConfig>

function fetchAccount(config: AccountConfig, ref: string) {
  return Promise.resolve({ fields: { credential: `${config.account}:${ref}` } })
}

// A declaration the clone cannot build: its own config points at a
// dotenv file that is not there.
function brokenBootstrap(source: string): SecretEntries {
  return {
    prod: { source, config: { account: { from: 'dotenv', ref: '/no/such/file', key: 'ACCOUNT' } } },
  }
}

/** A RAM VFS that asks to be handed back live. */
class LiveRAM extends RAMVFS {
  override getState(): ReturnType<RAMVFS['getState']> {
    // Through a variable: the literal fails RAMVFSState's excess-property check.
    const state = { ...super.getState(), needs_override: true }
    return state
  }
}

/** A live VFS whose state, like S3's, carries no content. */
class ConfigOnlyRAM extends RAMVFS {
  override getState(): ReturnType<RAMVFS['getState']> {
    return { type: 'ram', needs_override: true } as unknown as ReturnType<RAMVFS['getState']>
  }

  override loadState(): void {
    return
  }
}

async function rootOnLive(live: RAMVFS): Promise<Workspace> {
  const ws = new Workspace({ '/a': new RAMVFS() }, { mode: MountMode.WRITE })
  let state: WorkspaceStateDict
  try {
    state = await toStateDict(ws)
  } finally {
    await ws.close()
  }
  return Workspace.fromState(state, {}, { '/': live })
}

function capped(): Mount {
  return new Mount(new RAMVFS(), {
    commandLimits: { [ALL_COMMANDS]: new Limit({ walkLimit: 3 }) },
  })
}

const HOST = { Workspace, buildVfs } as unknown as ServerHost

describe('cloneWorkspaceWithOverride', () => {
  it('runs the clone on the source clock', async () => {
    const vfs = new GoogleDriveVFS({ clientId: 'c', refreshToken: 'r' })
    const clock = new ManualClock()
    const src = new Workspace({ '/g': vfs }, { mode: MountMode.WRITE, clock })
    try {
      const clone = await cloneWorkspaceWithOverride(src, null, HOST)
      try {
        expect(clone.clock).toBe(clock)
        expect(vfs.client.tokenManager.clock).toBe(clock)
      } finally {
        await clone.close()
      }
    } finally {
      await src.close()
    }
  })

  it('starts the clone at an override system_time', async () => {
    const src = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.WRITE, clock: new ManualClock(), systemTime: '2026-03-02T09:00:00Z' },
    )
    try {
      const kept = await cloneWorkspaceWithOverride(src, null, HOST)
      const moved = await cloneWorkspaceWithOverride(
        src,
        { system_time: '2026-07-01T21:58:17Z' },
        HOST,
      )
      try {
        expect(kept.systemTime).toBe('2026-03-02T09:00:00Z')
        expect(moved.systemTime).toBe('2026-07-01T21:58:17Z')
        expect((await moved.shell('date -u +%FT%T')).stdoutText).toBe('2026-07-01T21:58:17\n')
      } finally {
        await kept.close()
        await moved.close()
      }
    } finally {
      await src.close()
    }
  })

  it.each(['yesterday', 1782943097])('refuses an override system_time of %s', (value) => {
    expect(() => overrideSystemTime({ system_time: value as string })).toThrow()
  })

  it.each([['fx'], { fx: 'new' }, { fx: { token: 'new' } }])(
    'refuses override tools of %j',
    (value) => {
      expect(() =>
        overrideTools({ tools: value as unknown as NonNullable<OverrideShape['tools']> }),
      ).toThrow()
    },
  )

  it('uses source names with or without CLI aliases', () => {
    const tools = {
      deepwiki: { source: { mcp: 'https://example.test' }, interfaces: { cli: 'wiki' } },
      wiki: { config: { account: 'other' } },
      api: { source: { openapi: './spec.yaml' }, config: { base_url: 'https://example.test' } },
    }
    expect(overrideTools({ tools })).toEqual({
      deepwiki: { url: 'https://example.test' },
      wiki: { account: 'other' },
      api: { spec: './spec.yaml', base_url: 'https://example.test' },
    })
    expect(overrideTools({ tools: { deepwiki: { config: { token: 'new' } } } })).toEqual({
      deepwiki: { token: 'new' },
    })
  })

  it('runs an MCP command on its machine', () => {
    const tools = {
      box: {
        source: { mcp: { command: 'npx', args: ['srv'], cwd: '/srv' } },
        machine: 'sandbox',
        config: { env: { TOKEN: 't' } },
      },
    }
    expect(overrideTools({ tools })).toEqual({
      box: {
        command: 'npx',
        args: ['srv'],
        cwd: '/srv',
        env: { TOKEN: 't' },
        machine: 'sandbox',
      },
    })
  })

  it('keeps the recorded system_time without one', () => {
    expect(overrideSystemTime(null)).toBeUndefined()
    expect(overrideSystemTime({ mounts: {} })).toBeUndefined()
  })

  it('produces an independent workspace whose writes do not touch the source', async () => {
    const src = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    await src.shell('echo source-only > /file.txt')
    const clone = await cloneWorkspaceWithOverride(src, null, HOST)
    await clone.shell('echo clone-write > /file.txt')
    const srcRead = await src.shell('cat /file.txt')
    expect(srcRead.stdoutText.trim()).toBe('source-only')
    const cloneRead = await clone.shell('cat /file.txt')
    expect(cloneRead.stdoutText.trim()).toBe('clone-write')
    await src.close()
    await clone.close()
  })

  it('leaves a null override write to the saved policy', async () => {
    // null means absent, as on every other entry point.
    const built = await buildOverrideMounts(
      { mounts: { '/r': { vfs: 'ram', write: null } } },
      null,
      buildVfs,
    )
    expect((built['/r/'] as Mount).options.write).toBeUndefined()
  })

  it('carries an override mount capacity in its config', async () => {
    const built = await buildOverrideMounts(
      { mounts: { '/d': { vfs: 'ram', config: { capacity: '1KB' } } } },
      null,
      buildVfs,
    )
    const vfs = (built['/d/'] as Mount).vfs
    expect(vfs instanceof RAMVFS ? vfs.usage?.limit : undefined).toBe(1024)
  })

  it('keeps a mount limit unless the override names one', async () => {
    const src = new Workspace({ '/a': capped(), '/b': capped() })
    try {
      const clone = await cloneWorkspaceWithOverride(
        src,
        {
          mounts: { '/b': { vfs: 'ram', command_limits: { [ALL_COMMANDS]: { walk_limit: 5 } } } },
        },
        HOST,
      )
      try {
        expect(['/a/', '/b/'].map((p) => clone.mount(p).vfs.walkLimit)).toEqual([3, 5])
      } finally {
        await clone.close()
      }
    } finally {
      await src.close()
    }
  })

  it('has the GraphQL operations an override keeps', async () => {
    const document = 'query Version { version } mutation Wipe { wipe }'
    const config = { base_url: 'https://example.invalid/graphql' }
    const src = new Workspace({ '/a': new RAMVFS() }, { mode: MountMode.EXEC })
    src.registerCli('api', buildCli(buildSource(document)), config)
    const override = { tools: { api: { config: { ...config, operations: ['version'] } } } }
    const kept = await cloneWorkspaceWithOverride(src, null, HOST)
    const fewer = await cloneWorkspaceWithOverride(src, override, HOST)
    try {
      expect((await kept.shell('api --help')).stdoutText).toContain('{version,wipe}')
      expect((await fewer.shell('api --help')).stdoutText).toContain('{version}')
    } finally {
      await Promise.all([src.close(), kept.close(), fewer.close()])
    }
  })

  it('keeps the declared source instances', async () => {
    // State carries the env pointers and never the `secrets:` block
    // behind them, so a clone that does not carry the declarations
    // answers the first read with an unknown source.
    registerSecrets('acct-clone', AccountConfig, (config: AccountConfig, ref: string) =>
      Promise.resolve({ fields: { credential: `${config.account}:${ref}` } }),
    )
    const src = new Workspace(
      { '/': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        secrets: { prod: { source: 'acct-clone', config: { account: 'a1' } } },
        env: { TOKEN: { from: 'prod', ref: 'r', key: 'credential' } },
      },
    )
    const clone = await cloneWorkspaceWithOverride(src, null, HOST)
    const read = await clone.shell('echo "$TOKEN"')
    expect(read.exitCode).toBe(0)
    expect(read.stdoutText.trim()).toBe('a1:r')
    await src.close()
    await clone.close()
  })

  it('lets an override replace the declared instances', async () => {
    // A staging clone points at its own accounts; keeping the source
    // workspace's would leave it reading production.
    registerSecrets('acct-override', AccountConfig, (config: AccountConfig, ref: string) =>
      Promise.resolve({ fields: { credential: `${config.account}:${ref}` } }),
    )
    const src = new Workspace(
      { '/': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        secrets: { prod: { source: 'acct-override', config: { account: 'live' } } },
        env: { TOKEN: { from: 'prod', ref: 'r', key: 'credential' } },
      },
    )
    const clone = await cloneWorkspaceWithOverride(
      src,
      {
        secrets: { prod: { source: 'acct-override', config: { account: 'staging' } } },
      },
      HOST,
    )
    expect((await clone.shell('echo "$TOKEN"')).stdoutText.trim()).toBe('staging:r')
    await src.close()
    await clone.close()
  })

  it('reads a pointer in an override mount config', async () => {
    // An override mount is built before the clone exists, so its
    // credential is fetched against the declarations the clone will
    // run with -- unresolved, the pointer reached the VFS's own
    // schema as a mapping.
    registerSecrets('acct-mount', AccountConfig, (config: AccountConfig, ref: string) =>
      Promise.resolve({ fields: { credential: `${config.account}:${ref}` } }),
    )
    const src = new Workspace(
      { '/': new RAMVFS(), '/slack': await buildVfs('slack', { token: 'xoxb-src' }) },
      { mode: MountMode.WRITE },
    )
    const clone = await cloneWorkspaceWithOverride(
      src,
      {
        secrets: { prod: { source: 'acct-mount', config: { account: 'live' } } },
        mounts: {
          '/slack': {
            vfs: 'slack',
            config: { token: { from: 'prod', ref: 'bot', key: 'credential' } },
          },
        },
      },
      HOST,
    )
    const mounted = clone.mount('/slack').vfs as SlackVFS
    expect(mounted.config.token).toBe('live:bot')
    await src.close()
    await clone.close()
  })

  it('builds no source for a clone whose override names no pointer', async () => {
    // The declarations travel with the clone as declarations, the way
    // they did into the source workspace, and are built by the first
    // line that fills a managed variable. Building them here would read
    // a bootstrap file on behalf of an override that named no pointer.
    registerSecrets('acct-lazy', AccountConfig, fetchAccount)
    const src = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.WRITE, secrets: brokenBootstrap('acct-lazy') },
    )
    const clone = await cloneWorkspaceWithOverride(src, null, HOST)
    expect(Object.keys(clone.declaredSources)).toEqual(['prod'])
    await clone.close()
    // An override that swaps a mount without naming a pointer is the
    // same case.
    const swapped = await cloneWorkspaceWithOverride(src, { mounts: { '/': { vfs: 'ram' } } }, HOST)
    await swapped.close()
    await src.close()
  })

  it('still builds the declared sources for an override pointer', async () => {
    registerSecrets('acct-wanted', AccountConfig, fetchAccount)
    const src = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.WRITE, secrets: brokenBootstrap('acct-wanted') },
    )
    await expect(
      cloneWorkspaceWithOverride(
        src,
        {
          mounts: {
            '/slack': {
              vfs: 'slack',
              config: { token: { from: 'prod', ref: 'bot', key: 'credential' } },
            },
          },
        },
        HOST,
      ),
    ).rejects.toThrow('secrets.prod.config.account')
    await src.close()
  })

  it.each([
    ['LiveRAM', () => new LiveRAM()],
    ['ConfigOnlyRAM', () => new ConfigOnlyRAM()],
  ])('shares a scratch root left alone on a live VFS through a clone (%s)', async (_n, live) => {
    const src = await rootOnLive(live())
    try {
      expect((await src.shell('echo hi > /f')).exitCode).toBe(0)
      const cloned = await cloneWorkspaceWithOverride(src, null, HOST)
      try {
        expect(cloned.mount('/').vfs).toBe(src.mount('/').vfs)
        expect((await cloned.shell('cat /f')).stdoutText).toBe('hi\n')
        expect(cloned.syntheticRoot).toBe(true)
      } finally {
        await cloned.close()
      }
    } finally {
      await src.close()
    }
  })

  it('keeps the scratch root the scratch root under a clone override for it', async () => {
    const src = new Workspace({ '/a': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      expect((await src.shell('echo hi > /f')).exitCode).toBe(0)
      const cloned = await cloneWorkspaceWithOverride(
        src,
        { mounts: { '/': { vfs: 'ram' } } },
        HOST,
      )
      try {
        expect((await cloned.shell('cat /f')).stdoutText).toBe('hi\n')
        expect(cloned.syntheticRoot).toBe(true)
      } finally {
        await cloned.close()
      }
    } finally {
      await src.close()
    }
  })
})
