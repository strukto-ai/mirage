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

import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type CliRun, runCli } from '../tests/fixtures/run_cli.ts'
import { ENV_AUTH_MODE, ENV_AUTH_TOKEN, ENV_DAEMON_PORT, ENV_DAEMON_URL, ENV_TOKEN } from './env.ts'

const TOKEN = 'vfs-test-token'
// Bytes that are not UTF-8, split across chunks.
const BINARY = [
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]),
  Buffer.from([0xff, 0xfe, 0x00]),
  Buffer.from([0xc3]),
]
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function run(
  args: string[],
  verb = 'read',
): Promise<{ code: number | null; stdout: Buffer; posted: unknown[] }> {
  const posted: unknown[] = []
  const stub = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      if (req.url === '/v1/workspaces/demo/vfs/read') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as { stream?: boolean }
        posted.push(body)
        if (body.stream === true) {
          res.writeHead(200, { 'content-type': 'application/octet-stream' })
          for (const chunk of BINARY) res.write(chunk)
          res.end()
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: Buffer.concat(BINARY).toString('base64') }))
        return
      }
      if (req.url?.startsWith('/v1/workspaces/demo/vfs/') === true) {
        posted.push(JSON.parse(Buffer.concat(chunks).toString('utf-8')))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ items: ['/a.py'] }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
  })
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = stub.address() as AddressInfo
    const home = mkdtempSync(join(tmpdir(), 'mirage-vfs-'))
    tempDirs.push(home)
    const { code, bytes } = await runCli(['workspace', 'vfs', verb, ...args], {
      MIRAGE_HOME: home,
      [ENV_DAEMON_URL]: `http://127.0.0.1:${String(port)}`,
      [ENV_DAEMON_PORT]: String(port),
      [ENV_AUTH_MODE]: 'local',
      [ENV_AUTH_TOKEN]: TOKEN,
      [ENV_TOKEN]: TOKEN,
    })
    return { code, stdout: bytes, posted }
  } finally {
    await new Promise((resolve) => stub.close(resolve))
  }
}

describe('mirage workspace vfs read', () => {
  it('writes the bytes as they are', async () => {
    const { code, stdout, posted } = await run(['/img.png', '-w', 'demo'])
    expect(code).toBe(0)
    expect(stdout.equals(Buffer.concat(BINARY))).toBe(true)
    expect(posted).toEqual([{ path: '/img.png', stream: true }])
  }, 60_000)

  it('keeps the JSON answer with --json', async () => {
    const { code, stdout, posted } = await run(['/img.png', '--json', '-w', 'demo'])
    expect(code).toBe(0)
    expect(JSON.parse(stdout.toString('utf-8'))).toBe(Buffer.concat(BINARY).toString('base64'))
    expect(posted).toEqual([{ path: '/img.png' }])
  }, 60_000)
})

describe('mirage workspace vfs <call>', () => {
  it('prints what the call returned', async () => {
    const { code, stdout, posted } = await run(['/data', '-w', 'demo'], 'readdir')
    expect(code).toBe(0)
    expect(stdout.toString('utf-8')).toContain('/a.py')
    expect(stdout.toString('utf-8')).not.toContain('"items"')
    expect(posted).toEqual([{ path: '/data' }])
  }, 60_000)
})

interface Answered {
  url: string
  body: unknown
}

/**
 * A daemon that answers every call with `status` and `answer`, keeping each
 * call's URL and body.
 */
async function answering(
  status: number,
  answer: unknown,
): Promise<{ url: string; calls: Answered[]; server: Server }> {
  const calls: Answered[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      if (req.url === '/v1/health') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
        return
      }
      calls.push({ url: req.url ?? '', body: JSON.parse(Buffer.concat(chunks).toString()) })
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(answer))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${String(port)}`, calls, server }
}

async function vfs(
  status: number,
  answer: unknown,
  args: string[],
  opts: { stdin?: string; tty?: boolean } = {},
): Promise<CliRun & { calls: Answered[] }> {
  const daemon = await answering(status, answer)
  try {
    const home = mkdtempSync(join(tmpdir(), 'mirage-vfs-'))
    tempDirs.push(home)
    const r = await runCli(
      ['workspace', 'vfs', ...args, '-w', 'demo'],
      { MIRAGE_HOME: home, MIRAGE_CONTEXT: '', [ENV_DAEMON_URL]: daemon.url, [ENV_TOKEN]: TOKEN },
      opts,
    )
    return { ...r, calls: daemon.calls }
  } finally {
    daemon.server.close()
  }
}

const ANSWER = { entry: { size: 1 }, stored: true }

describe('mirage workspace vfs <call> arguments', () => {
  // Each call's body holds what its arguments name, in the kinds the daemon
  // reads: bytes as base64 (stdin when not given), a numeric owner as a
  // number, a flag only when set.
  it.each([
    [['write', '/a', '--data', 'hi'], undefined, { path: '/a', data: 'aGk=' }],
    [['write', '/a'], 'from stdin', { path: '/a', data: 'ZnJvbSBzdGRpbg==' }],
    [
      ['setattr', '/a', '--uid', '1000', '--gid', 'wheel', '--mode', '420'],
      undefined,
      { path: '/a', uid: 1000, gid: 'wheel', mode: 420 },
    ],
    [['stat', '/a', '--nofollow'], undefined, { path: '/a', nofollow: true }],
    [['stat', '/a'], undefined, { path: '/a' }],
    [['truncate', '/a', '5'], undefined, { path: '/a', length: 5 }],
  ])('%j sends its arguments in their kinds', async (args, stdin, body) => {
    const r = await vfs(200, ANSWER, args, stdin === undefined ? {} : { stdin })
    expect(r.code).toBe(0)
    expect(r.calls).toEqual([{ url: `/v1/workspaces/demo/vfs/${args[0] ?? ''}`, body }])
  })

  it('sends a session and explain as query params', async () => {
    const said = { call: 'unlink', paths: ['/a'], outcome: 'allow' }
    const r = await vfs(200, { explanation: said }, ['unlink', '/a', '-s', 's1', '--explain'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual(said)
    expect(r.calls[0]?.url).toBe('/v1/workspaces/demo/vfs/unlink?session_id=s1&explain=true')
  })
})

describe('mirage workspace vfs <call> failures', () => {
  const denied = {
    error: {
      code: 'denied',
      message: 'unlink /a: Permission denied',
      errno: 'EACCES',
      decision: { reason: 'read-only mount' },
    },
  }

  it("prints a refused call's errno and the policy's reason", async () => {
    const r = await vfs(403, denied, ['unlink', '/a'])
    expect(r.code).toBe(1)
    expect(r.stderr).toBe('unlink /a: Permission denied (EACCES)\npolicy denied: read-only mount\n')
  })

  it('exits 2 for a failed call without an errno', async () => {
    const r = await vfs(404, { error: { code: 'not_found', message: 'no workspace' } }, [
      'stat',
      '/a',
    ])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('no workspace')
  })

  it("prints a refused read's errno instead of bytes", async () => {
    const gone = { error: { message: 'read /gone: No such file', errno: 'ENOENT' } }
    const r = await vfs(404, gone, ['read', '/gone'])
    expect(r.code).toBe(1)
    expect(r.bytes.length).toBe(0)
    expect(r.stderr).toBe('read /gone: No such file (ENOENT)\n')
  })
})

describe('mirage workspace vfs <call> on a terminal', () => {
  it('prints an explanation and a result as a person reads them', async () => {
    const said = {
      call: 'unlink',
      paths: ['/a', '/b'],
      outcome: 'deny',
      reason: 'read-only',
      error: 'EACCES',
    }
    const tty = { tty: true }
    const explain = ['unlink', '/a', '--explain']
    expect((await vfs(200, { explanation: said }, explain, tty)).stdout).toBe(
      'unlink /a /b  [deny: read-only]  EACCES\n',
    )
    const plain = { ...said, outcome: 'allow', reason: '', error: '' }
    expect((await vfs(200, { explanation: plain }, explain, tty)).stdout).toBe(
      'unlink /a /b  [allow]\n',
    )
    expect((await vfs(200, { data: 'aGk=' }, ['getxattr', '/a', 'user.k'], tty)).stdout).toBe(
      'hi\n',
    )
    expect((await vfs(200, { items: ['/a', '/b'] }, ['readdir', '/'], tty)).stdout).toBe('/a\n/b\n')
  })
})
