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

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type CliRun, runCli } from '../tests/fixtures/run_cli.ts'

interface Call {
  url: string
  body: unknown
}

let home = ''
let server: Server | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mirage-tools-'))
})

afterEach(() => {
  server?.close()
  server = undefined
  rmSync(home, { recursive: true, force: true })
})

/** The daemon's tool route: answers each call with `answer`, keeping it. */
async function toolRoute(
  answer: Record<string, unknown> = { text: 'done', is_error: false },
): Promise<{ url: string; calls: Call[] }> {
  const calls: Call[] = []
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      if (req.url === '/v1/health') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}')
        return
      }
      calls.push({ url: req.url ?? '', body: JSON.parse(Buffer.concat(chunks).toString()) })
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer))
    })
  })
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${String(port)}`, calls }
}

function tools(url: string, args: string[], stdin?: string): Promise<CliRun> {
  return runCli(
    ['workspace', 'tools', ...args, '-w', 'w'],
    { MIRAGE_HOME: home, MIRAGE_DAEMON_URL: url, MIRAGE_CONTEXT: '', MIRAGE_WORKSPACE: '' },
    stdin === undefined ? {} : { stdin },
  )
}

describe('mirage workspace tools', () => {
  // Each verb posts its own tool's input, with only the options given.
  it.each([
    [['shell', 'echo hi'], 'shell', { command: 'echo hi' }],
    [['read', '/a'], 'read', { path: '/a' }],
    [['read', '/a', '--offset', '2', '--limit', '5'], 'read', { path: '/a', offset: 2, limit: 5 }],
    [['write', '/a', '--content', 'text'], 'write', { path: '/a', content: 'text' }],
    [
      ['edit', '/a', 'old', 'new'],
      'edit',
      { path: '/a', old_string: 'old', new_string: 'new', replace_all: false },
    ],
    [
      ['edit', '/a', 'old', 'new', '--replace-all'],
      'edit',
      { path: '/a', old_string: 'old', new_string: 'new', replace_all: true },
    ],
    [['ls', '/d'], 'ls', { path: '/d' }],
    [['grep', 'x', '/d'], 'grep', { pattern: 'x', path: '/d' }],
    [
      ['grep', 'x', '/d', '-i', '-F', '--include', '*.py', '-C', '2', '-l', '-c', '-m', '3'],
      'grep',
      {
        pattern: 'x',
        path: '/d',
        ignore_case: true,
        fixed_strings: true,
        include: '*.py',
        context: 2,
        files_with_matches: true,
        count: true,
        max_count: 3,
      },
    ],
    [['glob', '**/*.py'], 'glob', { pattern: '**/*.py', path: '/' }],
    [['glob', '*.md', '/d'], 'glob', { pattern: '*.md', path: '/d' }],
    [['code_execute', '--code', 'print(1)'], 'code_execute', { code: 'print(1)' }],
    [
      ['code_execute', 'monty', '--code', 'print(1)'],
      'code_execute',
      { runtime: 'monty', code: 'print(1)' },
    ],
  ])('%j posts its input to its route', async (args, tool, body) => {
    const { url, calls } = await toolRoute()
    const r = await tools(url, args)
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ text: 'done', is_error: false })
    expect(calls).toEqual([{ url: `/v1/workspaces/w/tools/${tool}`, body }])
  })

  it('code_execute reads its program from stdin without --code', async () => {
    const { url, calls } = await toolRoute()
    expect((await tools(url, ['code_execute', 'quickjs'], '1 + 1')).code).toBe(0)
    expect(calls).toEqual([
      { url: '/v1/workspaces/w/tools/code_execute', body: { runtime: 'quickjs', code: '1 + 1' } },
    ])
  })

  it('code_execute leaves the runtime to the session', async () => {
    const { url, calls } = await toolRoute()
    expect((await tools(url, ['code_execute', '-s', 'agent'], 'print(1)\n')).code).toBe(0)
    expect(calls).toEqual([
      { url: '/v1/workspaces/w/tools/code_execute?session_id=agent', body: { code: 'print(1)\n' } },
    ])
  })

  it('write reads stdin without --content, and a session is a query param', async () => {
    const { url, calls } = await toolRoute()
    expect((await tools(url, ['write', '/a', '-s', 's1'], 'from stdin')).code).toBe(0)
    expect(calls).toEqual([
      {
        url: '/v1/workspaces/w/tools/write?session_id=s1',
        body: { path: '/a', content: 'from stdin' },
      },
    ])
  })

  it('posts the list --files reads from stdin and --edits from a file', async () => {
    const { url, calls } = await toolRoute()
    const files = [
      { path: '/a', content: 'a' },
      { path: '/b', content: 'b' },
    ]
    expect((await tools(url, ['write', '--files', '-'], JSON.stringify(files))).code).toBe(0)
    const edits = [{ path: '/a', old_string: 'x', new_string: 'y' }]
    const listed = join(home, 'edits.json')
    writeFileSync(listed, JSON.stringify(edits))
    expect((await tools(url, ['edit', '--edits', listed])).code).toBe(0)
    expect(calls).toEqual([
      { url: '/v1/workspaces/w/tools/write', body: { files } },
      { url: '/v1/workspaces/w/tools/edit', body: { edits } },
    ])
  })

  it('refuses a list beside the one-change form, or a text that is no list', async () => {
    const { url, calls } = await toolRoute()
    expect((await tools(url, ['write', '/a', '--files', '-'], '[]')).code).toBe(2)
    expect((await tools(url, ['edit', '--edits', '-', '--replace-all'], '[]')).code).toBe(2)
    expect((await tools(url, ['edit', '--edits', '-'], '{"path": "/a"}')).code).toBe(2)
    expect((await tools(url, ['edit', '--edits', '-'], 'not json')).code).toBe(2)
    const missing = await tools(url, ['write', '--files', '/nonexistent/files.json'])
    expect(missing.code).toBe(2)
    expect(missing.stderr).toContain('cannot read /nonexistent/files.json')
    expect((await tools(url, ['edit', '/a'])).code).toBe(2)
    expect((await tools(url, ['write'])).code).toBe(2)
    expect(calls).toEqual([])
  })

  it('exits 1 when the tool failed', async () => {
    const { url } = await toolRoute({ text: 'no such file', is_error: true })
    const r = await tools(url, ['read', '/gone'])
    expect(r.code).toBe(1)
    expect(JSON.parse(r.stdout)).toMatchObject({ text: 'no such file' })
  })
})
