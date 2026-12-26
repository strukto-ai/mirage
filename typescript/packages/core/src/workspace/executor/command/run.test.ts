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
import { CommandSpec } from '../../../commands/spec/types.ts'
import { CLIHandler } from '../../../commands/cli/types.ts'

import { BackendClient } from '../../../core/api/base.ts'
import { describe, expect, it } from 'vitest'
import { CLI } from '../../../commands/cli/types.ts'
import { IOResult } from '../../../io/types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { ops } from '../../../test-utils.ts'
import { MountMode, PathSpec } from '../../../types.ts'
import { PROCESS_DEPTH_LIMIT } from '../../../execution/constants.ts'
import type { ExecuteFn } from '../../expand/types.ts'
import { SessionState } from '../../session/session.ts'
import { Workspace } from '../../workspace/workspace.ts'
import { callShell } from './run.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

function warmWorkspace(): [Workspace, RAMVFS, RAMVFS] {
  const ram = new RAMVFS()
  const other = new RAMVFS()
  // An account CLI's service caches reads, so a body already read is served
  // warm; forcing it on RAM reproduces that without a network backend.
  ;(ram as unknown as { cachesReads: boolean }).cachesReads = true
  ;(other as unknown as { cachesReads: boolean }).cachesReads = true
  const ws = new Workspace({ '/r': ram, '/o': other }, { cache: {}, mode: MountMode.WRITE })
  return [ws, ram, other]
}

async function seed(ram: RAMVFS, other: RAMVFS): Promise<void> {
  await ops(ram).write(PathSpec.fromStrPath('/a.txt'), ENC.encode('v1\n'))
  await ops(other).write(PathSpec.fromStrPath('/b.txt'), ENC.encode('v1\n'))
}

async function warm(ws: Workspace): Promise<void> {
  await ws.shell('cat /r/a.txt')
  await ws.shell('ls /r')
  await ws.shell('cat /o/b.txt')
}

async function mutateOutOfBand(ram: RAMVFS, other: RAMVFS): Promise<void> {
  await ops(ram).write(PathSpec.fromStrPath('/a.txt'), ENC.encode('v2\n'))
  await ops(ram).write(PathSpec.fromStrPath('/new.txt'), ENC.encode('fresh\n'))
  await ops(other).write(PathSpec.fromStrPath('/b.txt'), ENC.encode('v2\n'))
}

async function readBack(ws: Workspace): Promise<[string, string, string]> {
  return [
    DEC.decode((await ws.shell('cat /r/a.txt')).stdout),
    DEC.decode((await ws.shell('ls /r')).stdout),
    DEC.decode((await ws.shell('cat /o/b.txt')).stdout),
  ]
}

/** A client whose writes reach only the client it targets. */
class ReachesOne extends BackendClient {
  constructor(private readonly target: BackendClient) {
    super()
  }

  override reaches(peer: BackendClient): boolean {
    return peer === this.target
  }
}

describe('MountRegistry.dropCaches', () => {
  it('drops bodies as well as listings, on every mount', async () => {
    // A stale listing hides a create; a stale body hides an edit. The cached
    // body is the one that answers without reaching the service, so clearing
    // the index alone leaves `cat` serving pre-write content. A write by no
    // named client may have reached any mount, so every mount drops.
    const [ws, ram, other] = warmWorkspace()
    try {
      await seed(ram, other)
      await warm(ws)
      expect(DEC.decode((await ws.shell('cat /r/a.txt')).stdout)).toContain('v1')
      await mutateOutOfBand(ram, other)
      await ws.registry.dropCaches()
      const [body, listing, otherBody] = await readBack(ws)
      expect(body).toContain('v2')
      expect(listing).toContain('new.txt')
      expect(otherBody).toContain('v2')
    } finally {
      await ws.close()
    }
  })

  it('drops only the mounts the writing client reaches', async () => {
    const [ws, ram, other] = warmWorkspace()
    try {
      await seed(ram, other)
      await warm(ws)
      await mutateOutOfBand(ram, other)
      await ws.registry.dropCaches(new ReachesOne(ram.client))
      const [body, listing, otherBody] = await readBack(ws)
      expect(body).toContain('v2')
      expect(listing).toContain('new.txt')
      expect(otherBody).toContain('v1')
    } finally {
      await ws.close()
    }
  })
})

function outOfBandWriter(ram: RAMVFS): () => Promise<[Uint8Array, IOResult]> {
  // A leaf that reaches its service past every mount, as an account CLI does:
  // the file lands in the store, and no vfs path was touched.
  return async () => {
    await ops(ram).write(PathSpec.fromStrPath('/made.txt'), ENC.encode('made\n'))
    return [ENC.encode('ok\n'), new IOResult()]
  }
}

describe('a CLI write and the mount caches', () => {
  it('an account CLI write refreshes every mount', async () => {
    // Nothing on the CLI names the mount and nothing on the mount names the
    // CLI: a write verb on a CLI with a config model is the whole signal.
    const [ws, ram, other] = warmWorkspace()
    try {
      ws.registerCli(
        'acme',
        new CLI({
          spec: new CommandSpec({
            name: 'acme',
            subcommands: [new CommandSpec({ name: 'close' })],
          }),
          handlers: { close: new CLIHandler({ fn: outOfBandWriter(ram), write: true }) },
          configModel: (input) => input,
        }),
        { token: 't' },
      )
      await seed(ram, other)
      await warm(ws)
      await mutateOutOfBand(ram, other)
      expect((await ws.shell('acme close')).exitCode).toBe(0)
      const [body, listing, otherBody] = await readBack(ws)
      expect(body).toContain('v2')
      expect(listing).toContain('made.txt')
      expect(otherBody).toContain('v2')
    } finally {
      await ws.close()
    }
  })

  it('an account CLI write refreshes only the mounts its client reaches', async () => {
    // A client that says which mounts its writes can reach (a gh install
    // reaches only github mounts) costs the others no reload.
    const [ws, ram, other] = warmWorkspace()
    try {
      ws.registerCli(
        'acme',
        new CLI({
          spec: new CommandSpec({
            name: 'acme',
            subcommands: [new CommandSpec({ name: 'close' })],
          }),
          handlers: { close: new CLIHandler({ fn: outOfBandWriter(ram), write: true }) },
          configModel: (input) => input,
          client: () => new ReachesOne(ram.client),
        }),
        { token: 't' },
      )
      await seed(ram, other)
      await warm(ws)
      await mutateOutOfBand(ram, other)
      expect((await ws.shell('acme close')).exitCode).toBe(0)
      const [body, listing, otherBody] = await readBack(ws)
      expect(body).toContain('v2')
      expect(listing).toContain('made.txt')
      expect(otherBody).toContain('v1')
    } finally {
      await ws.close()
    }
  })

  it('an account CLI read keeps every mount warm', async () => {
    const [ws, ram, other] = warmWorkspace()
    try {
      ws.registerCli(
        'acme',
        new CLI({
          spec: new CommandSpec({ name: 'acme', subcommands: [new CommandSpec({ name: 'peek' })] }),
          handlers: { peek: new CLIHandler({ fn: outOfBandWriter(ram) }) },
          configModel: (input) => input,
        }),
        { token: 't' },
      )
      await seed(ram, other)
      await warm(ws)
      await mutateOutOfBand(ram, other)
      expect((await ws.shell('acme peek')).exitCode).toBe(0)
      // RAM lists its store live, so the cached body is what shows the
      // mount stayed warm.
      const [body, , otherBody] = await readBack(ws)
      expect(body).toContain('v1')
      expect(otherBody).toContain('v1')
    } finally {
      await ws.close()
    }
  })

  it('a mount-tier CLI write drops nothing', async () => {
    // A CLI without a config model (git) writes through the dispatcher, which
    // invalidates the paths it touched as it went; a blanket drop would only
    // cost every other mount a reload.
    const [ws, ram, other] = warmWorkspace()
    try {
      ws.registerCli(
        'tool',
        new CLI({
          spec: new CommandSpec({ name: 'tool', subcommands: [new CommandSpec({ name: 'poke' })] }),
          handlers: { poke: new CLIHandler({ fn: outOfBandWriter(ram), write: true }) },
        }),
      )
      await seed(ram, other)
      await warm(ws)
      await mutateOutOfBand(ram, other)
      expect((await ws.shell('tool poke')).exitCode).toBe(0)
      const [body, , otherBody] = await readBack(ws)
      expect(body).toContain('v1')
      expect(otherBody).toContain('v1')
    } finally {
      await ws.close()
    }
  })
})

describe('callShell', () => {
  it('fails a call past the nesting limit and runs nothing', async () => {
    const ran: string[] = []
    const execute: ExecuteFn = (command) => {
      ran.push(command)
      return Promise.resolve(new IOResult())
    }
    const deep = new SessionState({ sessionId: 's', processDepth: PROCESS_DEPTH_LIMIT })
    const said = await callShell(execute, deep, undefined)('echo hi')
    expect([said.exitCode, await said.stderrStr(), ran]).toEqual([
      1,
      'process nesting limit (16) reached\n',
      [],
    ])
    const near = new SessionState({ sessionId: 's', processDepth: PROCESS_DEPTH_LIMIT - 1 })
    expect((await callShell(execute, near, undefined)('echo hi')).exitCode).toBe(0)
    expect(ran).toEqual(['echo hi'])
  })
})
