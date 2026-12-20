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

import type { Action, CommandContext, Policy } from '@struktoai/mirage-core/policy/index'
import { SessionProfile } from '@struktoai/mirage-core/policy/profile'
import { MountMode } from '@struktoai/mirage-core/types'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { Workspace } from '@struktoai/mirage-node'
import { describe, expect, it } from 'vitest'
import { mirageOperations } from './operations.ts'

const DEC = new TextDecoder()

function mkWs(policies: Policy[] = []): Workspace {
  const ram = new RAMVFS()
  return new Workspace({ '/': ram }, { mode: MountMode.WRITE, policies })
}

async function streamed(ws: Workspace, command: string): Promise<[string, number | null]> {
  const chunks: Buffer[] = []
  const result = await mirageOperations(ws).bash.exec(command, '/', {
    onData: (data) => chunks.push(data),
  })
  return [Buffer.concat(chunks).toString(), result.exitCode]
}

describe('mirageOperations.read', () => {
  it('reads file as Buffer', async () => {
    const ws = mkWs()
    await ws.vfs.write('/hello.txt', 'hi')
    const ops = mirageOperations(ws)
    const buf = await ops.read.readFile('/hello.txt')
    expect(Buffer.isBuffer(buf)).toBe(true)
    expect(buf.toString()).toBe('hi')
  })

  it('access throws on missing file', async () => {
    const ops = mirageOperations(mkWs())
    await expect(ops.read.access('/missing.txt')).rejects.toThrow()
  })
})

describe('mirageOperations.write', () => {
  it('writes file content', async () => {
    const ws = mkWs()
    const ops = mirageOperations(ws)
    await ops.write.writeFile('/out.txt', 'data')
    expect(DEC.decode(await ws.vfs.read('/out.txt'))).toBe('data')
  })

  it('mkdir creates nested directories', async () => {
    const ws = mkWs()
    const ops = mirageOperations(ws)
    await ops.write.mkdir('/a/b/c')
    expect(await ws.vfs.isDir('/a/b/c')).toBe(true)
  })

  it('mkdir is idempotent, concurrent calls included', async () => {
    const ws = mkWs()
    const ops = mirageOperations(ws)
    await ops.write.mkdir('/a/b')
    await ops.write.mkdir('/a/b')
    await Promise.all([ops.write.mkdir('/a/c'), ops.write.mkdir('/a/c')])
    expect(await ws.vfs.isDir('/a/b')).toBe(true)
    expect(await ws.vfs.isDir('/a/c')).toBe(true)
  })
})

describe('mirageOperations.edit', () => {
  it('keeps binary reads intact and refuses text edits on invalid UTF-8', async () => {
    const ws = mkWs()
    const data = new Uint8Array([97, 255])
    await ws.vfs.write('/binary', data)
    const ops = mirageOperations(ws)
    expect(await ops.read.readFile('/binary')).toEqual(Buffer.from(data))
    await expect(ops.edit.readFile('/binary')).rejects.toThrow("file '/binary' is not valid UTF-8")
    expect(await ws.vfs.read('/binary')).toEqual(data)
  })

  it('round-trips read + write', async () => {
    const ws = mkWs()
    await ws.vfs.write('/f.txt', 'old')
    const ops = mirageOperations(ws)
    const buf = await ops.edit.readFile('/f.txt')
    await ops.edit.writeFile('/f.txt', `${buf.toString()} + new`)
    expect(DEC.decode(await ws.vfs.read('/f.txt'))).toBe('old + new')
  })

  it('rejects an edit after the file changed since the agent read it', async () => {
    const ws = mkWs()
    await ws.vfs.write('/f.txt', 'original')
    const ops = mirageOperations(ws)
    await ops.read.readFile('/f.txt')
    await ws.vfs.write('/f.txt', 'changed elsewhere')

    await expect(ops.edit.readFile('/f.txt')).rejects.toMatchObject({
      code: 'STALE_WRITE',
      virtualPath: '/f.txt',
    })

    await ops.read.readFile('/f.txt')
    expect((await ops.edit.readFile('/f.txt')).toString()).toBe('changed elsewhere')
  })

  it('rejects a write when the file changes while an edit is in progress', async () => {
    const ws = mkWs()
    await ws.vfs.write('/f.txt', 'original')
    const ops = mirageOperations(ws)
    await ops.edit.readFile('/f.txt')
    await ws.vfs.write('/f.txt', 'changed elsewhere')

    await expect(ops.edit.writeFile('/f.txt', 'replacement')).rejects.toThrow(
      'changed since it was read; read it again before writing',
    )
    expect(DEC.decode(await ws.vfs.read('/f.txt'))).toBe('changed elsewhere')
  })
})

describe('mirageOperations stale write protection', () => {
  it('rejects an overwrite after the file changed since the agent read it', async () => {
    const ws = mkWs()
    await ws.vfs.write('/f.txt', 'original')
    const ops = mirageOperations(ws)
    await ops.read.readFile('/f.txt')
    await ws.vfs.write('/f.txt', 'changed elsewhere')

    await expect(ops.write.writeFile('/f.txt', 'replacement')).rejects.toThrow(
      'changed since it was read; read it again before writing',
    )
    expect(DEC.decode(await ws.vfs.read('/f.txt'))).toBe('changed elsewhere')
  })

  it('restores overwrite permission on a complete read but never through grep', async () => {
    const ws = mkWs()
    const ops = mirageOperations(ws)
    await ops.write.writeFile('/f.txt', 'old')
    await ws.vfs.write('/f.txt', 'changed elsewhere')
    await ops.grep.readFile('/f.txt')
    await expect(ops.write.writeFile('/f.txt', 'bad')).rejects.toMatchObject({
      code: 'STALE_WRITE',
    })
    expect((await ops.read.readFile('/f.txt')).toString()).toBe('changed elsewhere')
    await ops.write.writeFile('/f.txt', 'replacement')
    expect(DEC.decode(await ws.vfs.read('/f.txt'))).toBe('replacement')
  })

  it('can disable stale write protection', async () => {
    const ws = mkWs()
    await ws.vfs.write('/f.txt', 'original')
    const ops = mirageOperations(ws, { staleWriteProtection: false })
    await ops.read.readFile('/f.txt')
    await ws.vfs.write('/f.txt', 'changed elsewhere')
    await ops.write.writeFile('/f.txt', 'replacement')
    expect(DEC.decode(await ws.vfs.read('/f.txt'))).toBe('replacement')
  })
})

describe('mirageOperations.bash', () => {
  it('executes echo and reports stdout via onData + exitCode 0', async () => {
    const ops = mirageOperations(mkWs())
    const chunks: Buffer[] = []
    const result = await ops.bash.exec('echo hello', '/', {
      onData: (data) => chunks.push(data),
    })
    expect(result.exitCode).toBe(0)
    expect(Buffer.concat(chunks).toString()).toBe('hello\n')
  })

  it('streams output while the command is still running', async () => {
    const ops = mirageOperations(mkWs())
    const chunks: string[] = []
    let finished = false
    let firstChunk!: () => void
    const first = new Promise<void>((resolve) => {
      firstChunk = resolve
    })
    const run = ops.bash
      .exec('echo first; sleep 0.3; echo second', '/', {
        onData: (data) => {
          chunks.push(data.toString())
          firstChunk()
        },
      })
      .finally(() => {
        finished = true
      })
    await first
    expect(finished).toBe(false)
    expect(chunks.join('')).toBe('first\n')
    const result = await run
    expect(result.exitCode).toBe(0)
    expect(chunks.join('')).toBe('first\nsecond\n')
  })

  it('reports non-zero exit code', async () => {
    const ops = mirageOperations(mkWs())
    const noop = (_: Buffer): void => undefined
    const result = await ops.bash.exec('false', '/', { onData: noop })
    expect(result.exitCode).not.toBe(0)
  })

  it('runs commands from the cwd supplied by Pi', async () => {
    const ws = mkWs()
    await ws.vfs.mkdir('/nested')
    const ops = mirageOperations(ws)
    const chunks: Buffer[] = []
    await ops.bash.exec('pwd', '/nested', {
      onData: (data) => chunks.push(data),
    })
    expect(Buffer.concat(chunks).toString()).toBe('/nested\n')
    expect(ws.cwd).toBe('/')
  })

  it('maps Pi cancellation to its expected aborted error', async () => {
    const ops = mirageOperations(mkWs())
    const controller = new AbortController()
    controller.abort()
    await expect(
      ops.bash.exec('echo never', '/', {
        onData: () => undefined,
        signal: controller.signal,
      }),
    ).rejects.toThrow('aborted')
  })

  it('maps Pi timeouts to its expected timeout error', async () => {
    const ops = mirageOperations(mkWs())
    await expect(
      ops.bash.exec('sleep 1', '/', {
        onData: () => undefined,
        timeout: 0.01,
      }),
    ).rejects.toThrow('timeout:0.01')
  })
})

describe('mirageOperations.grep', () => {
  it('isDirectory + readFile', async () => {
    const ws = mkWs()
    await ws.vfs.write('/a.txt', 'alpha\nbeta\n')
    const ops = mirageOperations(ws)
    expect(await ops.grep.isDirectory('/')).toBe(true)
    expect(await ops.grep.isDirectory('/a.txt')).toBe(false)
    expect(await ops.grep.readFile('/a.txt')).toBe('alpha\nbeta\n')
  })
})

describe('mirageOperations.find', () => {
  it('glob walks workspace and matches pattern', async () => {
    const ws = mkWs()
    await ws.vfs.write('/a.ts', 'x')
    await ws.vfs.mkdir('/sub')
    await ws.vfs.write('/sub/b.ts', 'y')
    await ws.vfs.write('/sub/c.txt', 'z')
    const ops = mirageOperations(ws)
    const matches = await ops.find.glob('**/*.ts', '/', { ignore: [], limit: 100 })
    expect(matches.sort()).toEqual(['/a.ts', '/sub/b.ts'])
  })

  it('glob respects limit', async () => {
    const ws = mkWs()
    await ws.vfs.write('/a.ts', 'x')
    await ws.vfs.write('/b.ts', 'y')
    await ws.vfs.write('/c.ts', 'z')
    const ops = mirageOperations(ws)
    const matches = await ops.find.glob('**/*.ts', '/', { ignore: [], limit: 2 })
    expect(matches.length).toBe(2)
  })

  it('glob honors ignore patterns', async () => {
    const ws = mkWs()
    await ws.vfs.write('/keep.ts', 'x')
    await ws.vfs.mkdir('/skip')
    await ws.vfs.write('/skip/y.ts', 'y')
    const ops = mirageOperations(ws)
    const matches = await ops.find.glob('**/*.ts', '/', {
      ignore: ['skip/**', 'skip'],
      limit: 100,
    })
    expect(matches).toEqual(['/keep.ts'])
  })

  it('exists', async () => {
    const ws = mkWs()
    await ws.vfs.write('/x.txt', 'x')
    const ops = mirageOperations(ws)
    expect(await ops.find.exists('/x.txt')).toBe(true)
    expect(await ops.find.exists('/nope.txt')).toBe(false)
  })
})

describe('mirageOperations.ls', () => {
  it('exists + stat + readdir', async () => {
    const ws = mkWs()
    await ws.vfs.mkdir('/d')
    await ws.vfs.write('/d/x.txt', 'x')
    await ws.vfs.write('/d/y.txt', 'y')
    const ops = mirageOperations(ws)
    expect(await ops.ls.exists('/d')).toBe(true)
    const stat = await ops.ls.stat('/d')
    expect(stat.isDirectory()).toBe(true)
    const entries = await ops.ls.readdir('/d')
    expect(entries.sort()).toEqual(['x.txt', 'y.txt'])
  })
})

describe('mirageOperations.bash and a refusal', () => {
  class NoDeletes implements Policy {
    preCommand(ctx: CommandContext): Action | null {
      if (ctx.command === 'rm') return { kind: 'deny', reason: 'no deletes' }
      return null
    }
  }

  it('names the reason after a bare Permission denied', async () => {
    const ws = mkWs([new NoDeletes()])
    await ws.vfs.write('/x', 'hush')
    const [data, exitCode] = await streamed(ws, 'rm /x')
    expect(exitCode).toBe(126)
    expect(data).toBe('rm: Permission denied\npolicy denied: no deletes\n')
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

describe('mirageOperations sessionId', () => {
  it('acts as the session, under its profile', async () => {
    const ws = await guardedWs()
    const ops = mirageOperations(ws, { sessionId: 'agent' })
    const chunks: Buffer[] = []
    const ran = await ops.bash.exec('cat /vault/key.txt', '/', {
      onData: (data) => chunks.push(data),
    })
    await expect(ops.read.readFile('/vault/key.txt')).rejects.toThrow()
    expect(await ops.find.exists('/vault/key.txt')).toBe(false)
    expect(await ops.ls.readdir('/')).not.toContain('vault')
    expect(ran.exitCode).not.toBe(0)
    expect((await mirageOperations(ws).read.readFile('/vault/key.txt')).toString()).toBe('key\n')
    await ws.close()
  })
})
