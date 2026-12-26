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

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../tests/fixtures/run_cli.ts'
import { DaemonClient } from './client.ts'
import { LoginError } from './credentials.ts'
import { buildProgram } from './main.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('mirage CLI program', () => {
  it.each(['--version', '-V'])('prints only the installed version for %s', async (flag) => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string
    }
    const result = await runCli([flag])
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(pkg.version + '\n')
    expect(result.stderr).toBe('')
  })

  it('registers expected subcommands', () => {
    const program = buildProgram()
    const names = program.commands.map((c) => c.name())
    expect(names.sort()).toEqual(
      [
        'api',
        'codex-exec',
        'connection',
        'context',
        'daemon',
        'login',
        'logout',
        'machine',
        'mcp',
        'policy',
        'rpc',
        'shell',
        'ssh-proxy',
        'tool',
        'vfs',
        'whoami',
        'workspace',
      ].sort(),
    )
  })

  it('workspace subcommand has the lifecycle commands', () => {
    const program = buildProgram()
    const ws = program.commands.find((c) => c.name() === 'workspace')
    expect(ws).toBeDefined()
    const sub = ws?.commands.map((c) => c.name()).sort() ?? []
    expect(sub).toEqual(
      [
        'allow',
        'clone',
        'create',
        'delete',
        'deny',
        'doctor',
        'get',
        'logs',
        'list',
        'list-asks',
        'list-jobs',
        'list-lines',
        'list-machines',
        'list-processes',
        'load',
        'session',
        'set-profile',
        'shell',
        'snapshot',
        'start',
        'stop',
        'tools',
        'vfs',
        'vfs-md',
        'skill-md',
      ].sort(),
    )
  })

  it('daemon subcommand has its lifecycle and config', () => {
    const program = buildProgram()
    const d = program.commands.find((c) => c.name() === 'daemon')
    const sub = d?.commands.map((c) => c.name()).sort() ?? []
    expect(sub).toEqual(['config', 'kill', 'restart', 'status', 'stop'].sort())
  })

  it.each([
    [['shell', '-c', 'true', '--workspace_id', 'w'], "unknown option '--workspace_id'"],
    [['shell', '-c', 'true', '--session_id', 's'], "unknown option '--session_id'"],
    [['workspace', 'vfs', 'stat', '/', '--workspace_id', 'w'], "unknown option '--workspace_id'"],
    [['workspace', 'session', 'list', '--workspace_id', 'w'], "unknown option '--workspace_id'"],
    [['mcp', '--session_id', 's'], "unknown option '--session_id'"],
    [['workspace', 'list-lines', 'w'], 'too many arguments'],
    [['workspace', 'list-machines', 'w'], 'too many arguments'],
  ])('refuses %j as a usage error with exit 2', async (args, said) => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${String(code)}`)
    })
    const err: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      err.push(String(chunk))
      return true
    })
    await expect(buildProgram().parseAsync(args, { from: 'user' })).rejects.toThrow('exit 2')
    expect(err.join('')).toContain(said)
  })
})

describe('mirage main', () => {
  it("keeps the caller's exit code out of a run and puts it back after", async () => {
    const home = mkdtempSync(join(tmpdir(), 'mirage-main-'))
    const saved = process.exitCode
    process.exitCode = 7
    try {
      const r = await runCli(['context', 'list'], { MIRAGE_HOME: home, MIRAGE_CONTEXT: undefined })
      expect(r.code).toBe(0)
      expect(process.exitCode).toBe(7)
    } finally {
      process.exitCode = saved
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('turns an unknown context into one line and exit 2', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mirage-main-'))
    try {
      const r = await runCli(['--context', 'nope', 'whoami'], {
        MIRAGE_HOME: home,
        MIRAGE_CONTEXT: undefined,
      })
      expect(r.code).toBe(2)
      expect(r.stderr).toBe("no context 'nope'; run `mirage context list`\n")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('turns an ended login into one line and exit 1', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mirage-main-'))
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"items":[]}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    vi.spyOn(DaemonClient.prototype, 'token').mockRejectedValue(
      new LoginError('the token has expired'),
    )
    try {
      const { port } = server.address() as AddressInfo
      const r = await runCli(['workspace', 'list'], {
        MIRAGE_HOME: home,
        MIRAGE_CONTEXT: '',
        MIRAGE_DAEMON_URL: `http://127.0.0.1:${String(port)}`,
      })
      expect(r.code).toBe(1)
      expect(r.stderr).toBe('the token has expired\n')
    } finally {
      server.close()
      rmSync(home, { recursive: true, force: true })
    }
  })
})
