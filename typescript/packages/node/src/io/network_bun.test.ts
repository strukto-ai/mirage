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

import { CLI, CLIHandler } from '@struktoai/mirage-core/commands/cli/types'
import { CommandSpec } from '@struktoai/mirage-core/commands/spec/types'
import { IOResult } from '@struktoai/mirage-core/io/types'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Bun's fetch opens its connections itself, where no hook of node's sees them.
describe('a workspace on Bun', () => {
  const sent: string[] = []
  const ahead: string[] = []
  const preconnect = (url: string): void => {
    ahead.push(url)
  }
  const connectAhead = (url: string): void => {
    ;(Reflect.get(fetch, 'preconnect') as typeof preconnect)(url)
  }

  beforeEach(() => {
    sent.length = 0
    ahead.length = 0
    const versions = { value: { ...process.versions, bun: '1.3.5' } }
    vi.stubGlobal('process', Object.create(process, { versions }))
    vi.stubGlobal(
      'fetch',
      Object.assign(
        (input: string | URL) => {
          sent.push(String(input))
          return Promise.resolve(new Response('ok'))
        },
        { preconnect },
      ),
    )
    vi.stubGlobal('WebSocket', EventTarget)
    vi.resetModules()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it("holds a line's fetch to the network rule by host name", async () => {
    const { Workspace } = await import('../workspace.ts')
    const ws = new Workspace({ '/': new RAMVFS() }, { network: { allowed_domains: ['a.test'] } })
    const ask = (url: string): CLIHandler =>
      new CLIHandler({
        fn: async () => {
          connectAhead(url)
          await fetch(url)
          return [null, new IOResult()]
        },
      })
    ws.registerCli(
      'ask',
      new CLI({
        spec: new CommandSpec({
          name: 'ask',
          subcommands: ['a', 'b'].map((name) => new CommandSpec({ name })),
        }),
        handlers: { a: ask('http://a.test/'), b: ask('http://b.test/') },
      }),
    )
    try {
      expect((await ws.shell('ask a')).exitCode).toBe(0)
      expect((await ws.shell('ask b')).exitCode).not.toBe(0)
      expect(sent).toEqual(['http://a.test/'])
      expect(ahead).toEqual([])
      // The program's own fetch goes on as it was.
      connectAhead('http://b.test/')
      await fetch('http://b.test/')
      expect(sent).toEqual(['http://a.test/', 'http://b.test/'])
      expect(ahead).toEqual(['http://b.test/'])
    } finally {
      await ws.close()
    }
  })

  it('refuses a rule that denies an address, which it could not hold', async () => {
    const { Workspace } = await import('../workspace.ts')
    const network = { denied_domains: ['10.0.0.0/8'] }
    const unseen = /never sees the address/
    expect(() => new Workspace({ '/': new RAMVFS() }, { network })).toThrow(unseen)
    const profiles = { guest: { network } }
    expect(() => new Workspace({ '/': new RAMVFS() }, { profiles })).toThrow(unseen)
  })
})
