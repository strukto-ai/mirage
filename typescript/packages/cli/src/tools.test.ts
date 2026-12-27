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
  method: string
  url: string
  body?: unknown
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
  status = 200,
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
      const body = Buffer.concat(chunks).toString()
      calls.push({
        method: req.method ?? '',
        url: req.url ?? '',
        body: body === '' ? undefined : JSON.parse(body),
      })
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(answer))
    })
  })
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${String(port)}`, calls }
}

function tools(url: string, args: string[], stdin = '', tty = false): Promise<CliRun> {
  return runCli(
    ['workspace', 'tools', ...args, '-w', 'w'],
    { MIRAGE_HOME: home, MIRAGE_DAEMON_URL: url, MIRAGE_CONTEXT: '', MIRAGE_WORKSPACE: '' },
    { stdin, tty },
  )
}

describe('mirage workspace tools', () => {
  it('appears in workspace help', async () => {
    const result = await runCli(['workspace', '--help'], { MIRAGE_HOME: home })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Manage workspace tools')
  })

  it('rebases paths and interpolates env, sending only the tools map', async () => {
    const dir = home
    const file = join(dir, 'tools.yaml')
    writeFileSync(
      file,
      'tools:\n' +
        '  orders:\n' +
        '    source: {functions: ./orders.py}\n' +
        '    interfaces: {cli: shop, mcp: true, code_mode: false}\n' +
        '  catalog:\n' +
        '    source: {openapi: ./spec.yaml}\n' +
        "    config: {base_url: '${MIRAGE_CATALOG_URL}'}\n",
    )
    const { url, calls } = await toolRoute({}, 204)
    const result = await runCli(['workspace', 'tools', 'add', '-f', file, '-w', 'a/b'], {
      MIRAGE_HOME: dir,
      MIRAGE_DAEMON_URL: url,
      MIRAGE_CATALOG_URL: 'https://example.com',
    })
    expect(result).toMatchObject({ code: 0, stdout: '' })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/v1/workspaces/a%2Fb/tools' })
    expect(calls[0]?.body).toEqual({
      tools: {
        orders: {
          source: { functions: join(dir, 'orders.py') },
          interfaces: { cli: 'shop', mcp: true, code_mode: false },
        },
        catalog: {
          source: { openapi: join(dir, 'spec.yaml') },
          config: { base_url: 'https://example.com' },
        },
      },
    })
  })

  it.each([
    ['mounts: {}', 'tools mapping'],
    ['tools: []', 'tools mapping'],
    ['tools: {}', 'tools mapping'],
    ['tools: {git: {source: {cli: git}}}\nmounts: {}', 'tools mapping'],
    ["tools: {api: {source: {mcp: '${MIRAGE_UNSET_URL}'}}}", 'MIRAGE_UNSET_URL'],
  ])('refuses %j before posting', async (text, message) => {
    const dir = home
    const file = join(dir, 'tools.yaml')
    writeFileSync(file, text)
    const { url, calls } = await toolRoute({}, 204)
    const result = await runCli(['workspace', 'tools', 'add', '-f', file, '-w', 'demo'], {
      MIRAGE_HOME: dir,
      MIRAGE_DAEMON_URL: url,
      MIRAGE_UNSET_URL: undefined,
    })
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(message)
    expect(calls).toEqual([])
  })

  it('reports the current workspace’s refusal', async () => {
    const dir = home
    const file = join(dir, 'tools.json')
    writeFileSync(file, '{"tools":{"git":{"source":{"cli":"git"}}}}')
    const { url, calls } = await toolRoute({ error: { message: 'already installed' } }, 400)
    const result = await runCli(['workspace', 'tools', 'add', '--file', file], {
      MIRAGE_HOME: dir,
      MIRAGE_DAEMON_URL: url,
      MIRAGE_WORKSPACE: 'existing',
    })
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('already installed')
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/v1/workspaces/existing/tools' })
  })

  it('removes by source name and refuses path shortcuts before a request', async () => {
    const { url, calls } = await toolRoute({}, 204)
    const result = await tools(url, ['remove', 'a#b'])
    expect(result).toMatchObject({ code: 0, stdout: '' })
    expect(calls).toEqual([{ method: 'DELETE', url: '/v1/workspaces/w/tools/a%23b' }])
    for (const name of ['', '.', '..', 'a/b']) {
      expect((await tools(url, ['remove', name])).code).not.toBe(0)
    }
    expect((await tools(url, ['add', 'tools.yaml'])).code).not.toBe(0)
    expect(calls).toHaveLength(1)
  })

  it('lists the session’s sources in JSON or a terminal table', async () => {
    const items = [{ name: 'deepwiki', kind: 'mcp', cli: 'wiki', mcp: true, code_mode: false }]
    const { url, calls } = await toolRoute({ items })
    const result = await tools(url, ['list', '-s', 'alice'])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(items)
    expect(calls).toEqual([{ method: 'GET', url: '/v1/workspaces/w/tools?session_id=alice' }])
    const tty = await tools(url, ['list'], '', true)
    expect(tty.stdout).toMatch(/deepwiki\s+mcp\s+wiki\s+yes\s+-/)
  })

  it('sends the requested filters and shows each available name and input schema', async () => {
    const items = [
      {
        source: 'deepwiki',
        cli: 'wiki read-wiki-structure',
        mcp: 'read_wiki_structure',
        code_mode: { monty: 'read_wiki_structure', quickjs: 'mcp__deepwiki__read_wiki_structure' },
        description: 'List pages',
        inputSchema: { required: ['repoName'] },
        readOnlyHint: true,
        outputSchema: { type: 'array' },
      },
    ]
    const { url, calls } = await toolRoute({ items })
    const result = await tools(url, [
      'search',
      'wiki',
      '--cli',
      '--mcp',
      '--code_mode',
      '--limit',
      '5',
      '-s',
      'alice',
    ])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(items)
    expect(calls).toEqual([
      {
        method: 'POST',
        url: '/v1/workspaces/w/tools/search?session_id=alice',
        body: { query: 'wiki', cli: true, mcp: true, code_mode: true, limit: 5 },
      },
    ])
    const tty = await tools(url, ['search', 'wiki'], '', true)
    expect(calls[1]?.body).toEqual({ query: 'wiki' })
    expect(tty.stdout.trim().split('\n')).toEqual([
      'deepwiki  List pages',
      '  CLI  wiki read-wiki-structure',
      '  MCP  read_wiki_structure',
      '  Monty  read_wiki_structure',
      '  QuickJS  mcp__deepwiki__read_wiki_structure',
      '  Read-only hint  yes',
      '  Input  {"required":["repoName"]}',
      '  Output  {"type":"array"}',
    ])
  })

  it('prints an empty list when no operation matches', async () => {
    const { url } = await toolRoute({ items: [] })
    expect(JSON.parse((await tools(url, ['search', 'absent'])).stdout)).toEqual([])
    expect((await tools(url, ['search', 'absent'], '', true)).stdout).toBe('No matching tools.\n')
  })

  it('calls with a JSON object from a file or stdin and defaults to empty', async () => {
    const args = { page: '東京', params: [1, 2.5] }
    const path = join(home, 'args.json')
    writeFileSync(path, JSON.stringify(args))
    const answer = { text: 'ok', is_error: false, mcp: { structuredContent: { page: '東京' } } }
    const { url, calls } = await toolRoute(answer)
    for (const source of ['-', path, undefined]) {
      const flags = source === undefined ? [] : ['--input', source]
      const result = await tools(
        url,
        ['call', 'wiki.read', ...flags, '-s', 'alice'],
        JSON.stringify(args),
      )
      expect(result.code).toBe(0)
      expect(JSON.parse(result.stdout)).toEqual(answer)
      expect(calls.at(-1)).toEqual({
        method: 'POST',
        url: '/v1/workspaces/w/tools/call?session_id=alice',
        body: { name: 'wiki.read', arguments: source === undefined ? {} : args },
      })
    }
  })

  it('exits 1 on a failed call', async () => {
    const answer = { text: 'missing page', is_error: true }
    const { url } = await toolRoute(answer)
    const result = await tools(url, ['call', 'wiki.read'])
    expect(result.code).toBe(1)
    expect(JSON.parse(result.stdout)).toEqual(answer)
  })

  it('exits 2 when the server refuses a call', async () => {
    const { url } = await toolRoute({ error: { message: 'denied' } }, 403)
    const result = await tools(url, ['call', 'wiki.read'])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('error 403: denied')
  })

  it('refuses invalid input and filters before any request', async () => {
    const { url, calls } = await toolRoute()
    for (const text of ['[]', 'null', 'bad json', '{"x":NaN}', '{"x":1e999}']) {
      const result = await tools(url, ['call', 'wiki.read', '--input', '-'], text)
      expect(result.code).toBe(2)
      expect(result.stderr).toContain('--input')
    }
    for (const limit of ['0', '101', '1.5', 'bad']) {
      expect((await tools(url, ['search', 'wiki', '--limit', limit])).code).toBe(2)
    }
    expect((await tools(url, ['search', ' '])).code).toBe(2)
    expect((await tools(url, ['search', 'x'.repeat(257)])).code).toBe(2)
    expect(calls).toEqual([])
  })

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
    [
      ['code_execute', '--code', 'print(1)'],
      'code_execute',
      { code: 'print(1)', yield_time_ms: 2 ** 31 - 1 },
    ],
    [
      ['code_execute', '--code', '// @exec: {"yield_time_ms":0}\ntext(1)'],
      'code_execute',
      { code: '// @exec: {"yield_time_ms":0}\ntext(1)', yield_time_ms: 2 ** 31 - 1 },
    ],
    [
      ['code_execute', '--code', '// @exec: {"max_output_tokens":1}\ntext(1)'],
      'code_execute',
      { code: '// @exec: {"max_output_tokens":1}\ntext(1)', yield_time_ms: 2 ** 31 - 1 },
    ],
    [
      ['code_execute', '--code', '// @exec: bad\ntext(1)'],
      'code_execute',
      { code: '// @exec: bad\ntext(1)', yield_time_ms: 2 ** 31 - 1 },
    ],
    [
      ['code_execute', 'monty', '--code', 'print(1)'],
      'code_execute',
      { runtime: 'monty', code: 'print(1)', yield_time_ms: 2 ** 31 - 1 },
    ],
    [
      ['code_execute', '--code', 'pass', '--yield-time-ms', '0', '--max-output-tokens', '42'],
      'code_execute',
      { code: 'pass', yield_time_ms: 0, max_output_tokens: 42 },
    ],
    [['code_wait', 'a'], 'code_wait', { cell_id: 'a' }],
    [
      ['code_wait', 'a', '--yield-time-ms', '1', '--max-tokens', '0', '--terminate'],
      'code_wait',
      { cell_id: 'a', yield_time_ms: 1, max_tokens: 0, terminate: true },
    ],
  ])('%j posts its input to its route', async (args, tool, body) => {
    const { url, calls } = await toolRoute()
    const r = await tools(url, args)
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ text: 'done', is_error: false })
    expect(calls).toEqual([{ method: 'POST', url: `/v1/workspaces/w/tools/${tool}`, body }])
  })

  it('code_execute reads its program from stdin without --code', async () => {
    const { url, calls } = await toolRoute()
    expect((await tools(url, ['code_execute', 'quickjs'], '1 + 1')).code).toBe(0)
    expect(calls).toEqual([
      {
        method: 'POST',
        url: '/v1/workspaces/w/tools/code_execute',
        body: { runtime: 'quickjs', code: '1 + 1', yield_time_ms: 2 ** 31 - 1 },
      },
    ])
  })

  it('code_execute leaves the runtime to the session', async () => {
    const { url, calls } = await toolRoute()
    expect((await tools(url, ['code_execute', '-s', 'agent'], 'print(1)\n')).code).toBe(0)
    expect(calls).toEqual([
      {
        method: 'POST',
        url: '/v1/workspaces/w/tools/code_execute?session_id=agent',
        body: { code: 'print(1)\n', yield_time_ms: 2 ** 31 - 1 },
      },
    ])
  })

  it('write reads stdin without --content, and a session is a query param', async () => {
    const { url, calls } = await toolRoute()
    expect((await tools(url, ['write', '/a', '-s', 's1'], 'from stdin')).code).toBe(0)
    expect(calls).toEqual([
      {
        method: 'POST',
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
      { method: 'POST', url: '/v1/workspaces/w/tools/write', body: { files } },
      { method: 'POST', url: '/v1/workspaces/w/tools/edit', body: { edits } },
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

  it('code_execute returns the program status', async () => {
    const failed = await toolRoute({ text: 'ValueError: bad input', is_error: true })
    expect((await tools(failed.url, ['code_execute'], "raise ValueError('bad input')")).code).toBe(
      1,
    )
  })

  it('code_execute returns an explicit yield', async () => {
    const answer = { text: 'Script running with cell ID a\n', cell_id: 'a', is_error: false }
    const { url, calls } = await toolRoute(answer)
    const result = await tools(url, ['code_execute'], 'yield_control()')
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(answer)
    expect(calls).toHaveLength(1)
  })

  it('exits 1 when the tool failed', async () => {
    const { url } = await toolRoute({ text: 'no such file', is_error: true })
    const r = await tools(url, ['read', '/gone'])
    expect(r.code).toBe(1)
    expect(JSON.parse(r.stdout)).toMatchObject({ text: 'no such file' })
  })
})
