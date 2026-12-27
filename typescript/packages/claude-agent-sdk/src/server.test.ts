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
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { MountMode } from '@struktoai/mirage-core/types'
import { SessionProfile, Workspace } from '@struktoai/mirage-node'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import * as shared from '@struktoai/mirage-core/workspace/agent/descriptions'
import { MirageServer } from './server.ts'

const DEC = new TextDecoder()

function mkWs(): Workspace {
  const ram = new RAMVFS()
  return new Workspace({ '/': ram }, { mode: MountMode.WRITE })
}

function firstText(r: { content: { text: string }[] }): string {
  return r.content[0]?.text ?? ''
}

describe('shell', () => {
  it('echoes', async () => {
    const result = await mkWs().tools.shell('echo hello')
    expect(firstText(result)).toContain('hello')
    expect(result.isError).not.toBe(true)
  })

  it('runs a pipe', async () => {
    const ws = mkWs()
    await ws.vfs.write('/pipe.txt', 'aaa\nbbb\naaa\n')
    const result = await ws.tools.shell('cat /pipe.txt | sort | uniq | wc -l')
    expect(firstText(result)).toContain('2')
  })
})

describe('read', () => {
  it('reads a file', async () => {
    const ws = mkWs()
    await ws.vfs.write('/hello.txt', 'line1\nline2\nline3\n')
    const result = await ws.tools.read('/hello.txt')
    expect(firstText(result)).toContain('line1')
    expect(firstText(result)).toContain('line2')
    expect(result.isError).not.toBe(true)
  })

  it('honors offset and limit', async () => {
    const ws = mkWs()
    await ws.vfs.write('/multi.txt', 'a\nb\nc\nd\ne\n')
    const result = await ws.tools.read('/multi.txt', 1, 2)
    const text = firstText(result)
    expect(text).toContain('b')
    expect(text).toContain('c')
    expect(text).not.toContain('a')
    expect(text).not.toContain('d')
  })

  it('errors on missing file', async () => {
    const result = await mkWs().tools.read('/nonexistent.txt')
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('not found')
  })
})

describe('write', () => {
  it('writes a new file', async () => {
    const ws = mkWs()
    const result = await ws.tools.write('/new.txt', 'hello world')
    expect(result.isError).not.toBe(true)
    expect(DEC.decode(await ws.vfs.read('/new.txt'))).toBe('hello world')
  })

  it('refuses an unread file', async () => {
    const ws = mkWs()
    await ws.vfs.write('/exists.txt', 'first')
    const result = await ws.tools.write('/exists.txt', 'second')
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('read all of it before overwriting it')
  })

  it('creates parent directories', async () => {
    const ws = mkWs()
    const result = await ws.tools.write('/nested/deep/file.txt', 'hi')
    expect(result.isError).not.toBe(true)
    expect(DEC.decode(await ws.vfs.read('/nested/deep/file.txt'))).toBe('hi')
  })
})

describe('edit', () => {
  it('replaces a string', async () => {
    const ws = mkWs()
    await ws.vfs.write('/edit.txt', 'foo bar baz')
    const result = await ws.tools.edit('/edit.txt', 'bar', 'qux')
    expect(result.isError).not.toBe(true)
    expect(DEC.decode(await ws.vfs.read('/edit.txt'))).toBe('foo qux baz')
  })

  it('errors on missing file', async () => {
    const result = await mkWs().tools.edit('/missing.txt', 'x', 'y')
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('not found')
  })

  it('errors when the string is not found', async () => {
    const ws = mkWs()
    await ws.vfs.write('/nostr.txt', 'hello world')
    const result = await ws.tools.edit('/nostr.txt', 'xyz', 'abc')
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('not found')
  })

  it('errors on multiple occurrences without replace_all', async () => {
    const ws = mkWs()
    await ws.vfs.write('/multi.txt', 'aa bb aa')
    const result = await ws.tools.edit('/multi.txt', 'aa', 'cc')
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('replace_all')
  })

  it('replaces all occurrences', async () => {
    const ws = mkWs()
    await ws.vfs.write('/all.txt', 'aa bb aa')
    const result = await ws.tools.edit('/all.txt', 'aa', 'cc', true)
    expect(result.isError).not.toBe(true)
    expect(DEC.decode(await ws.vfs.read('/all.txt'))).toBe('cc bb cc')
  })
})

describe('ls', () => {
  it('lists a directory', async () => {
    const ws = mkWs()
    await ws.tools.write('/dir/a.txt', 'a')
    await ws.tools.write('/dir/b.txt', 'b')
    const result = await ws.tools.ls('/dir')
    expect(firstText(result)).toContain('a.txt')
    expect(firstText(result)).toContain('b.txt')
  })
})

describe('grep', () => {
  it('searches recursively', async () => {
    const ws = mkWs()
    await ws.vfs.write('/search.txt', 'hello world\ngoodbye world\nhello again\n')
    const result = await ws.tools.grep('hello', '/')
    expect(firstText(result)).toContain('hello')
  })
})

describe('MirageServer', () => {
  it('exposes outstanding cells after the interpreter is shadowed', async () => {
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: { py: { provider: 'in_process', runtime: 'monty' } } },
    )
    const client = new Client({ name: 'mirage-test', version: '1.0.0' })
    try {
      const first = await ws.tools.codeExecute('monty', 'print(42)', { yieldTimeMs: 0 })
      await ws.shell('python3() { :; }')
      const [fromClient, toServer] = InMemoryTransport.createLinkedPair()
      await MirageServer(ws).instance.connect(toServer)
      await client.connect(fromClient)
      const names = (await client.listTools()).tools.map((entry) => entry.name)
      expect(names).not.toContain('code_execute')
      expect(names).toContain('code_wait')
      const done = await client.callTool({
        name: 'code_wait',
        arguments: { cell_id: first.cellId },
      })
      expect(done.content).toMatchObject([{ text: 'Script completed\n42\n' }])
    } finally {
      await client.close()
      await ws.close()
    }
  })

  it.each([true, false])(
    'selects a runtime only when both are allowed (%s)',
    async (both) => {
      const ws = new Workspace(
        { '/': new RAMVFS() },
        {
          mode: MountMode.EXEC,
          machines: {
            py: { provider: 'in_process', runtime: 'monty' },
            js: { provider: 'in_process', runtime: 'quickjs' },
          },
        },
      )
      ws.createSession('python', { profile: SessionProfile({ commands: { node: 'deny' } }) })
      const { instance } = MirageServer(ws, both ? {} : { sessionId: 'python' })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'mirage-test', version: '1.0.0' })
      try {
        await instance.connect(serverTransport)
        await client.connect(clientTransport)
        const code = (await client.listTools()).tools.find((entry) => entry.name === 'code_execute')
        expect(code?.description).toContain('Python')
        expect(code?.inputSchema.required?.slice().sort()).toEqual(
          both ? ['code', 'runtime'] : ['code'],
        )
        const runtime = code?.inputSchema.properties?.runtime
        if (both) expect(runtime).toMatchObject({ enum: ['monty', 'quickjs'] })
        else expect(runtime).toBeUndefined()
        const result = await client.callTool({
          name: 'code_execute',
          arguments: { code: 'print(6 * 7)', ...(both ? { runtime: 'monty' } : {}) },
        })
        expect(result.content).toMatchObject([{ type: 'text', text: '42\n' }])
        const started = await client.callTool({
          name: 'code_execute',
          arguments: { code: 'print(42)', yield_time_ms: 0, ...(both ? { runtime: 'monty' } : {}) },
        })
        const content = started.content as { text: string }[]
        const cell = content[0]?.text.split('\n')[0]?.split(' ').at(-1)
        const done = await client.callTool({ name: 'code_wait', arguments: { cell_id: cell } })
        expect(done.content).toMatchObject([{ type: 'text', text: 'Script completed\n42\n' }])
      } finally {
        await client.close()
        await ws.close()
      }
    },
    30_000,
  )

  it('advertises the shared input schemas', async () => {
    const ws = mkWs()
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const { instance } = MirageServer(ws)
    await instance.connect(serverTransport)
    const client = new Client({ name: 'mirage-test', version: '1.0.0' })
    await client.connect(clientTransport)
    const listed = new Map((await client.listTools()).tools.map((t) => [t.name, t]))
    const expected = {
      shell: shared.SHELL_INPUT,
      read: shared.READ_INPUT,
      write: shared.WRITE_INPUT,
      edit: shared.EDIT_INPUT,
      ls: shared.LS_INPUT,
      grep: shared.GREP_INPUT,
      glob: shared.GLOB_INPUT,
    }
    expect([...listed.keys()].sort()).toEqual(Object.keys(expected).sort())
    for (const [name, schema] of Object.entries(expected)) {
      const advertised = listed.get(name)?.inputSchema
      expect([...(advertised?.required ?? [])].sort()).toEqual([...schema.required].sort())
      const want = Object.fromEntries(
        Object.entries(
          schema.properties as Record<string, { type: string; description: string }>,
        ).map(([key, prop]) => [key, { type: prop.type, description: prop.description }]),
      )
      expect(advertised?.properties).toMatchObject(want)
    }
    expect(
      ['read', 'ls', 'grep', 'glob'].map((n) => listed.get(n)?.annotations?.readOnlyHint),
    ).toEqual([true, true, true, true])
    await client.close()
    await ws.close()
  })
})
