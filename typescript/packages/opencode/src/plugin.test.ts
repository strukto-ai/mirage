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

import type { ToolResult } from '@opencode-ai/plugin'
import { SessionProfile } from '@struktoai/mirage-core/policy/profile'
import { MountMode } from '@struktoai/mirage-core/types'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { Workspace } from '@struktoai/mirage-node'
import { describe, expect, it } from 'vitest'
import { miragePlugin, mirageTools } from './plugin.ts'

const DEC = new TextDecoder()

function mkWs(): Workspace {
  const ram = new RAMVFS()
  return new Workspace({ '/': ram }, { mode: MountMode.WRITE })
}

async function callTool(
  t: unknown,
  input: unknown,
  abort = new AbortController().signal,
): Promise<ToolResult> {
  const exec = (t as { execute?: (input: unknown, ctx: unknown) => unknown }).execute
  if (typeof exec !== 'function') throw new Error('tool has no execute')
  const ctx = {
    sessionID: 's',
    messageID: 'm',
    agent: 'a',
    abort,
  }
  const result = await exec(input, ctx)
  return result as ToolResult
}

describe('opencode mirageTools.read', () => {
  it('reads a text file', async () => {
    const ws = mkWs()
    await ws.vfs.write('/notes.txt', 'hello')
    const out = await callTool(mirageTools(ws).read, { filePath: '/notes.txt' })
    expect(out).toBe('hello')
  })

  it('returns error message for missing file', async () => {
    const out = await callTool(mirageTools(mkWs()).read, { filePath: '/missing.txt' })
    expect(out).toMatch(/^Error:/)
  })

  it('returns binary stub for non-text files', async () => {
    const ws = mkWs()
    await ws.vfs.write('/blob.bin', new Uint8Array([0, 1, 2, 3]))
    const out = await callTool(mirageTools(ws).read, { filePath: '/blob.bin' })
    expect(out).toContain('Binary file')
  })

  it('attaches PDFs for multimodal models', async () => {
    const ws = mkWs()
    await ws.vfs.write('/paper.pdf', new Uint8Array([0x25, 0x50, 0x44, 0x46]))
    const out = await callTool(mirageTools(ws).read, { filePath: '/paper.pdf' })
    expect(out).toMatchObject({
      attachments: [
        {
          type: 'file',
          mime: 'application/pdf',
          filename: 'paper.pdf',
        },
      ],
    })
  })
})

describe('opencode mirageTools.write', () => {
  it('writes a new file', async () => {
    const ws = mkWs()
    const out = await callTool(mirageTools(ws).write, { filePath: '/out.txt', content: 'data' })
    expect(out).toContain('/out.txt')
    expect(DEC.decode(await ws.vfs.read('/out.txt'))).toBe('data')
  })

  it('creates missing parent directories', async () => {
    const ws = mkWs()
    await callTool(mirageTools(ws).write, { filePath: '/a/b/c.txt', content: 'x' })
    expect(DEC.decode(await ws.vfs.read('/a/b/c.txt'))).toBe('x')
  })

  it('rejects an overwrite after the file changed since the session read it', async () => {
    const ws = mkWs()
    await ws.vfs.write('/out.txt', 'original')
    const tools = mirageTools(ws)
    await callTool(tools.read, { filePath: '/out.txt' })
    await ws.vfs.write('/out.txt', 'changed elsewhere')

    const out = await callTool(tools.write, { filePath: '/out.txt', content: 'replacement' })

    expect(out).toContain('changed since it was read')
    expect(DEC.decode(await ws.vfs.read('/out.txt'))).toBe('changed elsewhere')
  })

  it('allows a whole-file write after a complete reread of an external change', async () => {
    const ws = mkWs()
    const tools = mirageTools(ws)
    const filePath = '/out.txt'
    await callTool(tools.write, { filePath, content: 'one' })
    await ws.vfs.write(filePath, 'two')
    expect(await callTool(tools.read, { filePath })).toBe('two')
    expect(await callTool(tools.write, { filePath, content: 'three' })).toContain('Wrote')
    expect(DEC.decode(await ws.vfs.read(filePath))).toBe('three')
  })

  it('preserves a UTF-8 byte order mark across a reread and overwrite', async () => {
    const ws = mkWs()
    const tools = mirageTools(ws)
    const filePath = '/out.txt'
    await callTool(tools.write, { filePath, content: 'old' })
    const data = new TextEncoder().encode('\ufeffabc')
    await ws.vfs.write(filePath, data)
    const content = await callTool(tools.read, { filePath })
    expect(content).toBe('\ufeffabc')
    expect(await callTool(tools.write, { filePath, content })).toContain('Wrote')
    expect(await ws.vfs.read(filePath, { raw: true })).toEqual(data)
  })

  it('keeps the overwrite guard if text decoding lost bytes', async () => {
    const ws = mkWs()
    const tools = mirageTools(ws)
    const filePath = '/lossy.txt'
    const data = new Uint8Array([97, 255])
    await ws.vfs.write(filePath, data)
    expect(await callTool(tools.read, { filePath })).toBe('a\ufffd')
    expect(await callTool(tools.write, { filePath, content: 'bad' })).toContain(
      'changed since it was read',
    )
    expect(await ws.vfs.read(filePath)).toEqual(data)
  })

  it('restores writes after a changed file is returned as a complete attachment', async () => {
    const ws = mkWs()
    const tools = mirageTools(ws)
    const filePath = '/paper.pdf'
    await callTool(tools.write, { filePath, content: 'old' })
    await ws.vfs.write(filePath, '%PDF-1.7')
    expect(await callTool(tools.read, { filePath })).toMatchObject({
      attachments: [{ mime: 'application/pdf' }],
    })
    expect(await callTool(tools.write, { filePath, content: 'new' })).toContain('Wrote')
  })

  it('keeps the overwrite guard after returning only binary metadata', async () => {
    const ws = mkWs()
    const tools = mirageTools(ws)
    const filePath = '/blob.bin'
    await callTool(tools.write, { filePath, content: 'one' })
    const data = new Uint8Array([0, 1, 2, 3])
    await ws.vfs.write(filePath, data)
    expect(await callTool(tools.read, { filePath })).toContain('Binary file')
    expect(await callTool(tools.write, { filePath, content: 'three' })).toContain(
      'changed since it was read',
    )
    expect(await ws.vfs.read(filePath)).toEqual(data)
  })

  it('can disable stale write protection', async () => {
    const ws = mkWs()
    await ws.vfs.write('/out.txt', 'original')
    const tools = mirageTools(ws, { staleWriteProtection: false })
    await callTool(tools.read, { filePath: '/out.txt' })
    await ws.vfs.write('/out.txt', 'changed elsewhere')

    await callTool(tools.write, { filePath: '/out.txt', content: 'replacement' })

    expect(DEC.decode(await ws.vfs.read('/out.txt'))).toBe('replacement')
  })

  it('answers the error a read-only mount refuses the write with', async () => {
    // The tracker answers a refused file rather than throwing, so the tool
    // turns that answer into its error text itself.
    const ws = new Workspace({
      '/': [new RAMVFS(), MountMode.WRITE],
      '/ro': [new RAMVFS(), MountMode.READ],
    })

    const out = await callTool(mirageTools(ws).write, { filePath: '/ro/x.txt', content: 'x' })

    expect(out).toMatch(/^Error: /)
    expect(await ws.vfs.exists('/ro/x.txt')).toBe(false)
  })
})

describe('opencode mirageTools.edit', () => {
  it('refuses a text edit that would corrupt bytes outside the match', async () => {
    const ws = mkWs()
    const data = new Uint8Array([97, 255])
    await ws.vfs.write('/binary', data)
    const out = await callTool(mirageTools(ws).edit, {
      filePath: '/binary',
      oldString: 'a',
      newString: 'b',
    })
    expect(out).toBe("Error: file '/binary' is not valid UTF-8")
    expect(await ws.vfs.read('/binary')).toEqual(data)
  })

  it('replaces single occurrence', async () => {
    const ws = mkWs()
    await ws.vfs.write('/f.txt', 'foo bar baz')
    const out = await callTool(mirageTools(ws).edit, {
      filePath: '/f.txt',
      oldString: 'bar',
      newString: 'BAR',
    })
    expect(out).toContain('1 occurrence')
    expect(DEC.decode(await ws.vfs.read('/f.txt'))).toBe('foo BAR baz')
  })

  it('rejects multiple occurrences without replaceAll', async () => {
    const ws = mkWs()
    await ws.vfs.write('/f.txt', 'aa aa')
    const out = await callTool(mirageTools(ws).edit, {
      filePath: '/f.txt',
      oldString: 'aa',
      newString: 'X',
    })
    expect(out).toContain('appears 2 times')
  })

  it('replaces all when replaceAll is true', async () => {
    const ws = mkWs()
    await ws.vfs.write('/f.txt', 'aa aa')
    const out = await callTool(mirageTools(ws).edit, {
      filePath: '/f.txt',
      oldString: 'aa',
      newString: 'X',
      replaceAll: true,
    })
    expect(out).toContain('2 occurrences')
    expect(DEC.decode(await ws.vfs.read('/f.txt'))).toBe('X X')
  })

  it('returns error when string not found', async () => {
    const ws = mkWs()
    await ws.vfs.write('/f.txt', 'hello')
    const out = await callTool(mirageTools(ws).edit, {
      filePath: '/f.txt',
      oldString: 'world',
      newString: 'X',
    })
    expect(out).toContain('string not found')
  })

  it('rejects an edit after the file changed since the session read it', async () => {
    const ws = mkWs()
    await ws.vfs.write('/f.txt', 'original')
    const tools = mirageTools(ws)
    await callTool(tools.read, { filePath: '/f.txt' })
    await ws.vfs.write('/f.txt', 'changed elsewhere')

    const out = await callTool(tools.edit, {
      filePath: '/f.txt',
      oldString: 'changed',
      newString: 'updated',
    })

    expect(out).toContain('changed since it was read')
    expect(DEC.decode(await ws.vfs.read('/f.txt'))).toBe('changed elsewhere')
  })

  it('answers the error a read-only mount refuses the edit with', async () => {
    // The file is put there through a writable mount of the same store, so
    // the read-only one can read it but refuses to write it back.
    const ram = new RAMVFS()
    await new Workspace({ '/': [ram, MountMode.WRITE] }).vfs.write('/f.txt', 'hello')
    const ws = new Workspace({
      '/': [new RAMVFS(), MountMode.WRITE],
      '/ro': [ram, MountMode.READ],
    })

    const out = await callTool(mirageTools(ws).edit, {
      filePath: '/ro/f.txt',
      oldString: 'hello',
      newString: 'bye',
    })

    expect(out).toMatch(/^Error: /)
    expect(DEC.decode(await ws.vfs.read('/ro/f.txt'))).toBe('hello')
  })
})

describe('opencode mirageTools.ls', () => {
  it('lists entries with trailing slash for dirs', async () => {
    const ws = mkWs()
    await ws.vfs.write('/a.txt', 'a')
    await ws.vfs.mkdir('/d')
    const out = await callTool(mirageTools(ws).ls, { path: '/' })
    if (typeof out !== 'string') throw new Error('expected text output')
    const entries = out.split('\n').sort()
    expect(entries).toContain('/a.txt')
    expect(entries).toContain('/d/')
  })
})

describe('opencode mirageTools.bash', () => {
  it('runs a shell command and returns stdout', async () => {
    const out = await callTool(mirageTools(mkWs()).bash, { command: 'echo hello' })
    expect(out).toBe('hello')
  })

  it('captures stderr on failure', async () => {
    const out = await callTool(mirageTools(mkWs()).bash, { command: 'cat /nope.txt' })
    if (typeof out !== 'string') throw new Error('expected text output')
    expect(out.length).toBeGreaterThan(0)
  })
})

describe('opencode mirageTools.glob', () => {
  it('finds files matching a name pattern', async () => {
    const ws = mkWs()
    await ws.vfs.write('/a.ts', '')
    await ws.vfs.write('/b.ts', '')
    await ws.vfs.write('/c.md', '')
    const out = await callTool(mirageTools(ws).glob, { pattern: '*.ts' })
    expect(out).toContain('/a.ts')
    expect(out).toContain('/b.ts')
    expect(out).not.toContain('/c.md')
  })
})

describe('opencode mirageTools.grep', () => {
  it('finds text matches across files', async () => {
    const ws = mkWs()
    await ws.vfs.write('/a.txt', 'hello world')
    await ws.vfs.write('/b.txt', 'goodbye')
    const out = await callTool(mirageTools(ws).grep, { pattern: 'hello' })
    expect(out).toContain('/a.txt')
    expect(out).toContain('hello')
  })
})

describe('opencode tools under a path with a space', () => {
  it('glob and grep quote the root', async () => {
    const ws = mkWs()
    await ws.vfs.mkdir('/my dir')
    await ws.vfs.write('/my dir/a.txt', '-x marks')
    const tools = mirageTools(ws)
    expect(await callTool(tools.glob, { pattern: '*.txt', path: '/my dir' })).toBe('/my dir/a.txt')
    expect(await callTool(tools.grep, { pattern: '-x', path: '/my dir' })).toBe(
      '/my dir/a.txt:1:-x marks',
    )
  })
})

describe('opencode tools keep shell syntax literal', () => {
  it('glob and grep pass braces through unexpanded', async () => {
    const ws = mkWs()
    await ws.vfs.write('/item{1,2}.txt', 'item{1,2}')
    await ws.vfs.write('/item1.txt', 'item1')
    const tools = mirageTools(ws)
    expect(await callTool(tools.glob, { pattern: 'item{1,2}.txt' })).toBe('/item{1,2}.txt')
    expect(await callTool(tools.grep, { pattern: 'item{1,2}', path: '/item{1,2}.txt' })).toBe(
      '1:item{1,2}',
    )
  })
})

describe('opencode mirageTools.bash abort', () => {
  it('stops the line when OpenCode aborts the call', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(
      callTool(mirageTools(mkWs()).bash, { command: 'sleep 5' }, controller.signal),
    ).rejects.toThrow('execute aborted')
  })
})

describe('opencode miragePlugin', () => {
  it('returns a plugin that registers tools', async () => {
    const ws = mkWs()
    const plugin = miragePlugin(ws)
    const hooks = await (plugin as unknown as (input: unknown) => ReturnType<typeof plugin>)({})
    expect(hooks.tool).toBeDefined()
    expect(Object.keys(hooks.tool ?? {}).sort()).toEqual([
      'bash',
      'edit',
      'glob',
      'grep',
      'ls',
      'read',
      'write',
    ])
  })
})

describe('opencode resolver (per-session workspace)', () => {
  it('routes each session to its own workspace', async () => {
    const wsA = mkWs()
    const wsB = mkWs()
    await wsA.vfs.write('/note.txt', 'alice')
    await wsB.vfs.write('/note.txt', 'bob')
    const tools = mirageTools((ctx) => (ctx.sessionID === 'a' ? wsA : wsB))

    const exec = (t: unknown) =>
      (t as { execute: (a: unknown, c: unknown) => Promise<string> }).execute
    const ctxA = { sessionID: 'a', messageID: 'm', agent: '', abort: new AbortController().signal }
    const ctxB = { sessionID: 'b', messageID: 'm', agent: '', abort: new AbortController().signal }

    expect(await exec(tools.read)({ filePath: '/note.txt' }, ctxA)).toBe('alice')
    expect(await exec(tools.read)({ filePath: '/note.txt' }, ctxB)).toBe('bob')
  })

  it('keeps stale-read state isolated between sessions sharing a workspace', async () => {
    const ws = mkWs()
    await ws.vfs.write('/note.txt', 'one')
    const tools = mirageTools(ws)
    const exec = (t: unknown) =>
      (t as { execute: (a: unknown, c: unknown) => Promise<string> }).execute
    const ctxA = { sessionID: 'a', messageID: 'm', agent: '', abort: new AbortController().signal }
    const ctxB = { sessionID: 'b', messageID: 'm', agent: '', abort: new AbortController().signal }

    await exec(tools.read)({ filePath: '/note.txt' }, ctxA)
    await exec(tools.write)({ filePath: '/note.txt', content: 'two' }, ctxB)
    const out = await exec(tools.write)({ filePath: '/note.txt', content: 'three' }, ctxA)

    expect(out).toContain('changed since it was read')
    expect(DEC.decode(await ws.vfs.read('/note.txt'))).toBe('two')
  })
})

async function guardedWs(): Promise<Workspace> {
  const ws = new Workspace(
    { '/': new RAMVFS(), '/vault': new RAMVFS() },
    {
      mode: MountMode.WRITE,
      profiles: { guarded: SessionProfile({ paths: { hide: ['/vault'] } }) },
    },
  )
  await ws.shell('echo key > /vault/key.txt')
  ws.createSession('agent', { profile: 'guarded' })
  return ws
}

describe('opencode mirageTools sessionId', () => {
  it('acts as the session, under its profile', async () => {
    const ws = await guardedWs()
    const tools = mirageTools(ws, { sessionId: 'agent' })
    const read = await callTool(tools.read, { filePath: '/vault/key.txt' })
    const listed = await callTool(tools.ls, { path: '/' })
    const ran = await callTool(tools.bash, { command: 'cat /vault/key.txt' })
    expect(read).toEqual(expect.stringMatching(/^Error: /))
    expect(listed).not.toEqual(expect.stringContaining('vault'))
    expect(ran).toEqual(expect.stringContaining('No such file or directory'))
    await ws.close()
  })
})
