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

import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { devNull, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { Command } from 'commander'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../tests/fixtures/run_cli.ts'
import { formatExplanation, hasInput, app as registerShellCommand } from './shell.ts'

const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
const exitCode = process.exitCode

afterEach(() => {
  process.exitCode = exitCode
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  if (tty === undefined) delete (process.stdin as { isTTY?: boolean }).isTTY
  else Object.defineProperty(process.stdin, 'isTTY', tty)
})

describe('mirage shell', () => {
  it('reads an empty file or the null device as no input', () => {
    const home = mkdtempSync(join(tmpdir(), 'mirage-shell-input-'))
    try {
      const open = (path: string): boolean => {
        const fd = openSync(path, 'r')
        try {
          return hasInput(fd)
        } finally {
          closeSync(fd)
        }
      }
      writeFileSync(join(home, 'empty'), '')
      writeFileSync(join(home, 'full'), 'x')
      expect(open(join(home, 'empty'))).toBe(false)
      expect(open(join(home, 'full'))).toBe(true)
      expect(open(devNull)).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it.each([false, true])(
    'uses the same foreground stream transport (json=%s)',
    async (jsonOutput) => {
      const seen: string[] = []
      const server = createServer((req, res) => {
        req.resume()
        req.on('end', () => {
          const url = req.url ?? ''
          seen.push(`${req.method ?? ''} ${url}`)
          if (url === '/v1/health') {
            res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
            return
          }
          res.writeHead(200, { 'content-type': 'application/x-ndjson' }).end(
            [
              { stream: 'stdout', data: Buffer.from([0xe2]).toString('base64') },
              { stream: 'stderr', data: Buffer.from('diagnostic\n').toString('base64') },
              { stream: 'stdout', data: Buffer.from([0x82, 0xac, 0xff, 0]).toString('base64') },
              {
                status: 'done',
                result: { exit_code: 7, decision: { reason: 'test' } },
                error: null,
              },
            ]
              .map((value) => JSON.stringify(value) + '\n')
              .join(''),
          )
        })
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const home = mkdtempSync(join(tmpdir(), 'mirage-shell-'))
      const out: Buffer[] = []
      const err: Buffer[] = []
      const stdout = new Writable({
        write(data: Buffer, _encoding, done) {
          out.push(data)
          done()
        },
      })
      const stderr = new Writable({
        write(data: Buffer, _encoding, done) {
          err.push(data)
          done()
        },
      })
      try {
        const { port } = server.address() as AddressInfo
        vi.stubEnv('MIRAGE_HOME', home)
        vi.stubEnv('MIRAGE_DAEMON_URL', `http://127.0.0.1:${String(port)}`)
        Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true })
        vi.spyOn(process, 'stdout', 'get').mockReturnValue(stdout as typeof process.stdout)
        vi.spyOn(process, 'stderr', 'get').mockReturnValue(stderr as typeof process.stderr)
        const program = new Command()
        registerShellCommand(program)
        await program.parseAsync(
          ['shell', '-w', 'w', '-c', 'test', ...(jsonOutput ? ['--json'] : [])],
          { from: 'user' },
        )
        expect(process.exitCode).toBe(7)
        expect(seen).toEqual(['GET /v1/health', 'POST /v1/workspaces/w/shell?stream=true'])
        if (jsonOutput) {
          expect(JSON.parse(Buffer.concat(out).toString())).toEqual({
            exit_code: 7,
            decision: { reason: 'test' },
            stdout: '€�\0',
            stderr: 'diagnostic\n',
          })
          expect(Buffer.concat(err).length).toBe(0)
        } else {
          expect(Buffer.concat(out)).toEqual(Buffer.from([0xe2, 0x82, 0xac, 0xff, 0]))
          expect(Buffer.concat(err).toString()).toBe('diagnostic\npolicy denied: test\n')
        }
      } finally {
        vi.restoreAllMocks()
        server.closeAllConnections()
        server.close()
        rmSync(home, { recursive: true, force: true })
      }
    },
  )

  it('sends the machine a line names', async () => {
    const bodies: unknown[] = []
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        if (req.url === '/v1/health') {
          res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
          return
        }
        bodies.push(JSON.parse(Buffer.concat(chunks).toString()))
        res
          .writeHead(200, { 'content-type': 'application/x-ndjson' })
          .end(JSON.stringify({ status: 'done', result: { exit_code: 0 }, error: null }) + '\n')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const home = mkdtempSync(join(tmpdir(), 'mirage-shell-'))
    try {
      const { port } = server.address() as AddressInfo
      vi.stubEnv('MIRAGE_HOME', home)
      vi.stubEnv('MIRAGE_DAEMON_URL', `http://127.0.0.1:${String(port)}`)
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true })
      const program = new Command()
      registerShellCommand(program)
      await program.parseAsync(['shell', '-w', 'w', '-c', 'train', '--machine', 'gpu'], {
        from: 'user',
      })
      expect(bodies).toEqual([{ command: 'train', machine: 'gpu' }])
    } finally {
      server.closeAllConnections()
      server.close()
      rmSync(home, { recursive: true, force: true })
    }
  })

  it.each([
    [[], { command: 'env' }],
    [['--no-record'], { command: 'env', record: false }],
  ])('keeps a line out of history with --no-record (%j)', async (flags, body) => {
    const bodies: unknown[] = []
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        if (req.url === '/v1/health') {
          res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
          return
        }
        bodies.push(JSON.parse(Buffer.concat(chunks).toString()))
        res
          .writeHead(200, { 'content-type': 'application/x-ndjson' })
          .end(JSON.stringify({ status: 'done', result: { exit_code: 0 }, error: null }) + '\n')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const home = mkdtempSync(join(tmpdir(), 'mirage-shell-'))
    try {
      const { port } = server.address() as AddressInfo
      vi.stubEnv('MIRAGE_HOME', home)
      vi.stubEnv('MIRAGE_DAEMON_URL', `http://127.0.0.1:${String(port)}`)
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true })
      const program = new Command()
      registerShellCommand(program)
      await program.parseAsync(['shell', '-w', 'w', '-c', 'env', ...flags], { from: 'user' })
      expect(bodies).toEqual([body])
    } finally {
      server.closeAllConnections()
      server.close()
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('mirage shell --explain and a failed stream', () => {
  /** A daemon whose shell route answers `answer`, keeping each call. */
  async function shellRoute(
    answer: string,
  ): Promise<{ url: string; calls: { url: string; body: unknown }[]; close: () => void }> {
    const calls: { url: string; body: unknown }[] = []
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        if (req.url === '/v1/health') {
          res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
          return
        }
        calls.push({ url: req.url ?? '', body: JSON.parse(Buffer.concat(chunks).toString()) })
        res.writeHead(200, { 'content-type': 'application/json' }).end(answer)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    return {
      url: `http://127.0.0.1:${String(port)}`,
      calls,
      close: () => {
        server.closeAllConnections()
        server.close()
      },
    }
  }

  it('asks what a line would do in a session and a folder, and prints the answer', async () => {
    const explanation = { line: 'rm -rf /data', outcome: 'deny' }
    const daemon = await shellRoute(JSON.stringify(explanation))
    const home = mkdtempSync(join(tmpdir(), 'mirage-shell-'))
    try {
      const r = await runCli(
        ['shell', '-w', 'w', '-s', 's1', '--cwd', '/data', '-c', 'rm -rf /data'].concat([
          '--explain',
          '--json',
        ]),
        { MIRAGE_HOME: home, MIRAGE_DAEMON_URL: daemon.url, MIRAGE_CONTEXT: '' },
      )
      expect(r.code).toBe(0)
      expect(JSON.parse(r.stdout)).toEqual(explanation)
      expect(daemon.calls).toEqual([
        {
          url: '/v1/workspaces/w/shell?session_id=s1&explain=true',
          body: { command: 'rm -rf /data', cwd: '/data' },
        },
      ])
    } finally {
      daemon.close()
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('exits 2 with the reason a stream failed', async () => {
    const failed = JSON.stringify({ status: 'failed', result: null, error: 'session closed' })
    const daemon = await shellRoute(failed + '\n')
    const home = mkdtempSync(join(tmpdir(), 'mirage-shell-'))
    let stderr = ''
    try {
      vi.stubEnv('MIRAGE_HOME', home)
      vi.stubEnv('MIRAGE_DAEMON_URL', daemon.url)
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true })
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
        stderr += String(chunk)
        return true
      })
      vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        throw new Error(`exit ${String(code)}`)
      }) as never)
      const program = new Command()
      registerShellCommand(program)
      await expect(
        program.parseAsync(['shell', '-w', 'w', '-c', 'cat'], { from: 'user' }),
      ).rejects.toThrow('exit 2')
      expect(stderr).toBe('shell failed: session closed\n')
    } finally {
      vi.restoreAllMocks()
      daemon.close()
      rmSync(home, { recursive: true, force: true })
    }
  })
})

function command(text: string, outcome: string, reason = '', exitCode = 0) {
  return {
    type: 'command',
    text,
    outcome,
    exit_code: exitCode,
    reason,
    source: reason === '' ? '' : 'top',
    machine: '',
    children: [],
  }
}

describe('mirage workspace explain', () => {
  it('prints the line as its tree', () => {
    const cat = command('cat /data/keys/a', 'deny', 'sealed', 1)
    const echo = {
      ...command('echo $(cat /data/keys/a)', 'allow'),
      children: [{ type: 'substitution', text: 'cat /data/keys/a', children: [cat] }],
    }
    const said = {
      line: 'ls | wc -l && echo $(cat /data/keys/a)',
      outcome: 'deny',
      reason: 'sealed',
      answers: [],
      exit_code: 1,
      node: {
        type: 'line',
        text: 'ls | wc -l && echo $(cat /data/keys/a)',
        children: [
          {
            type: 'list',
            text: 'ls | wc -l && echo $(cat /data/keys/a)',
            children: [
              {
                type: 'pipeline',
                text: 'ls | wc -l',
                children: [command('ls', 'allow'), command('wc -l', 'allow')],
              },
              echo,
            ],
          },
        ],
      },
    }
    expect(formatExplanation(said).split('\n')).toEqual([
      'ls | wc -l && echo $(cat /data/keys/a)  [deny, exit 1: sealed]',
      '  list: ls | wc -l && echo $(cat /data/keys/a)',
      '    pipeline: ls | wc -l',
      '      ls  [allow]',
      '      wc -l  [allow]',
      '    echo $(cat /data/keys/a)  [allow]',
      '      substitution: cat /data/keys/a',
      '        cat /data/keys/a  [deny, exit 1: sealed]  top',
    ])
  })

  it('prints why a route places the line', () => {
    const python3 = { ...command("python3 -c 'import sqlite3'", 'allow'), machine: 'local' }
    const said = {
      line: "python3 -c 'import sqlite3'",
      outcome: 'allow',
      reason: '',
      answers: [
        {
          kind: 'route',
          machine: 'local',
          reason: 'monty has no sqlite3',
          policy: 'RoutePolicy',
        },
      ],
      exit_code: 0,
      node: { type: 'line', text: "python3 -c 'import sqlite3'", children: [python3] },
    }
    expect(formatExplanation(said).split('\n')).toEqual([
      "python3 -c 'import sqlite3'  [allow, exit 0]",
      '  on local: monty has no sqlite3',
      "  python3 -c 'import sqlite3'  [allow]  on local",
    ])
  })
})
