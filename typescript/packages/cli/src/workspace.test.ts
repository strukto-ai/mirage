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

import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type CliRun, runCli } from '../tests/fixtures/run_cli.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('mirage workspace create', () => {
  it('refuses a config naming an unset variable with exit 2, before any request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-workspace-'))
    tempDirs.push(dir)
    const config = join(dir, 'missing.yaml')
    writeFileSync(config, 'mounts:\n  /:\n    vfs: ram\n    mode: ${MIRAGE_TEST_UNSET_VARIABLE}\n')
    const { code, stderr } = await runCli(['workspace', 'create', config], {
      MIRAGE_HOME: dir,
      MIRAGE_DAEMON_URL: 'http://127.0.0.1:9',
      MIRAGE_TEST_UNSET_VARIABLE: undefined,
    })
    expect(code).toBe(2)
    expect(stderr).toContain('MIRAGE_TEST_UNSET_VARIABLE')
  })

  it.each([
    ['- a\n', 'config source must be a mapping'],
    ['mounts: [\n', 'Flow sequence'],
    ['mounts: {/d: {vfs: ram, colour: red}}\n', 'colour'],
  ])('refuses the config %j with exit 2, before any request', async (text, message) => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-workspace-'))
    tempDirs.push(dir)
    const config = join(dir, 'ws.yaml')
    writeFileSync(config, text)
    const { url, seen, server } = await fakeServer()
    try {
      const { code, stderr } = await runCli(['workspace', 'create', config], {
        MIRAGE_HOME: dir,
        MIRAGE_DAEMON_URL: url,
      })
      expect(code).toBe(2)
      expect(stderr).toContain(message)
      expect(seen).toEqual([])
    } finally {
      server.close()
    }
  })

  it('sends a saved policy name as written and rebases a relative script', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-workspace-'))
    tempDirs.push(dir)
    const config = join(dir, 'ws.yaml')
    writeFileSync(
      config,
      'mounts:\n  /:\n    vfs: ram\n' +
        'tools:\n  tally:\n    source: {script: ./tally.py}\n    machine: in_process\n' +
        'profiles:\n  reviewer:\n    policy:\n      pre_command:\n' +
        '        - script: guard.py\n        - script: ./local.py\n',
    )
    const { url, seen, server } = await fakeServer()
    try {
      expect(await mirage(url, dir, 'create', config)).toBe(0)
      const body = JSON.parse(seen[0]?.body ?? '') as { config: unknown }
      expect(body.config).toEqual({
        mounts: { '/': { vfs: 'ram' } },
        tools: { tally: { source: { script: join(dir, 'tally.py') }, machine: 'in_process' } },
        profiles: {
          reviewer: {
            policy: { pre_command: [{ script: 'guard.py' }, { script: join(dir, 'local.py') }] },
          },
        },
      })
    } finally {
      server.close()
    }
  })

  // This CLI's own daemon may be sent the create twice, since it can exit
  // as the request reaches it: named first, the create makes that workspace
  // however often it goes, never a second one.
  it('names its workspace for its own daemon', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-workspace-'))
    tempDirs.push(dir)
    const config = join(dir, 'ws.yaml')
    writeFileSync(config, 'mounts:\n  /:\n    vfs: ram\n')
    const { url, seen, server } = await fakeServer()
    try {
      expect(await mirage(url, dir, 'create', config)).toBe(0)
      const body = JSON.parse(seen[0]?.body ?? '') as { id: string }
      expect(body.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      )
    } finally {
      server.close()
    }
  })

  it('leaves the id to a config that names it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-workspace-'))
    tempDirs.push(dir)
    const config = join(dir, 'ws.yaml')
    writeFileSync(config, 'workspace_id: named\nmounts:\n  /:\n    vfs: ram\n')
    const { url, seen, server } = await fakeServer()
    try {
      expect(await mirage(url, dir, 'create', config)).toBe(0)
      expect(JSON.parse(seen[0]?.body ?? '')).not.toHaveProperty('id')
    } finally {
      server.close()
    }
  })

  // The server takes an empty id for none, so a create sent twice would
  // make two workspaces: the CLI names it, as it does for a config that
  // names none.
  it('takes an empty configured id for no name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-workspace-'))
    tempDirs.push(dir)
    const config = join(dir, 'ws.yaml')
    writeFileSync(config, "workspace_id: ''\nmounts:\n  /:\n    vfs: ram\n")
    const { url, seen, server } = await fakeServer()
    try {
      expect(await mirage(url, dir, 'create', config)).toBe(0)
      const body = JSON.parse(seen[0]?.body ?? '') as { id: string }
      expect(body.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      )
    } finally {
      server.close()
    }
  })

  // A remote server is sent the create once, and the hosted API reads a
  // caller's id as the workspace's name. 0.0.0.0 reaches this machine and
  // is no loopback name, so the CLI takes the server for a remote one.
  it('leaves the name to a remote server', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-workspace-'))
    tempDirs.push(dir)
    const config = join(dir, 'ws.yaml')
    writeFileSync(config, 'mounts:\n  /:\n    vfs: ram\n')
    const { url, seen, server } = await fakeServer()
    try {
      const remote = url.replace('127.0.0.1', '0.0.0.0')
      expect(await mirage(remote, dir, 'create', config)).toBe(0)
      expect(JSON.parse(seen[0]?.body ?? '')).not.toHaveProperty('id')
    } finally {
      server.close()
    }
  })
})

interface Seen {
  method: string
  url: string
  type: string
  body: string
}

/**
 * A server double: answers health, a snapshot, a load and an empty record
 * list, and keeps every other request.
 */
// What the fake answers every list route, under `items`.
const ROWS = [{ id: 'r1', state: 'running' }]

async function fakeServer(): Promise<{ url: string; seen: Seen[]; server: Server }> {
  const seen: Seen[] = []
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const url = req.url ?? ''
      if (url === '/v1/health') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}')
        return
      }
      seen.push({
        method: req.method ?? '',
        url,
        type: req.headers['content-type'] ?? '',
        body: Buffer.concat(chunks).toString('latin1'),
      })
      if (url.endsWith('/tools')) {
        if (url === '/v1/workspaces/existing/tools')
          res
            .writeHead(400, { 'content-type': 'application/json' })
            .end('{"error":{"code":"invalid_request","message":"already installed"}}')
        else res.writeHead(204).end()
        return
      }
      if (url.includes('/logs')) {
        if (url.includes('format=jsonl')) {
          res
            .writeHead(200, { 'content-type': 'application/x-ndjson' })
            .end('{"type":"command","command":"echo hi"}\n')
        } else {
          res
            .writeHead(200, { 'content-type': 'application/json' })
            .end('{"items":[],"next":"cursor"}')
        }
        return
      }
      if (req.method === 'DELETE' && url.endsWith('/missing')) {
        res
          .writeHead(404, { 'content-type': 'application/json' })
          .end('{"error":{"code":"not_found","message":"no workspace missing"}}')
        return
      }
      if (req.method === 'DELETE' && url.endsWith('/dropped')) {
        req.socket.destroy()
        return
      }
      if (req.method === 'DELETE' && url.endsWith('/moved')) {
        res.writeHead(302, { 'content-type': 'text/html' }).end('<html></html>')
        return
      }
      if (req.method === 'DELETE' && url.endsWith('/proxied')) {
        res.writeHead(200, { 'content-type': 'text/html' }).end('<html>ok</html>')
        return
      }
      // As the console answers a delete: no body.
      if (req.method === 'DELETE') {
        res.writeHead(204).end()
        return
      }
      if (
        req.method === 'GET' &&
        (url === '/v1/workspaces' ||
          /\/(sessions|asks|lines|jobs|processes|machines|doctor)(\?|$)/.test(url))
      ) {
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ items: ROWS }))
        return
      }
      if (url.endsWith('/dropped/snapshot')) {
        res.writeHead(200, { 'content-length': 100, connection: 'close' }).end('partial')
        return
      }
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/x-tar' })
        res.write('T')
        res.end('A\0R')
        return
      }
      const answer = url.endsWith('/snapshot')
        ? { id: 'w', key: 'a.tar', size: 3 }
        : { id: 'w2', mounts: [], sessions: [], created_at: 0 }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${String(port)}`, seen, server }
}

async function mirage(url: string, home: string, ...args: string[]): Promise<number | null> {
  return mirageWith({}, url, home, ...args)
}

async function mirageWith(
  extra: Record<string, string>,
  url: string,
  home: string,
  ...args: string[]
): Promise<number | null> {
  const { code } = await runCli(['workspace', ...args], {
    MIRAGE_WORKSPACE: '',
    MIRAGE_CONTEXT: '',
    ...extra,
    MIRAGE_HOME: home,
    MIRAGE_DAEMON_URL: url,
  })
  return code
}

describe('mirage workspace create from a template', () => {
  it('sends the template name and the -w id, and needs one of a file or a template', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-template-'))
    tempDirs.push(dir)
    const { url, seen, server } = await fakeServer()
    try {
      expect(await mirage(url, dir, 'create', '--template', 'base', '-w', 'my-ws')).toBe(0)
      expect(seen[0]).toMatchObject({ method: 'POST', url: '/v1/workspaces' })
      expect(JSON.parse(seen[0]?.body ?? '')).toEqual({ template: 'base', id: 'my-ws' })
      const config = join(dir, 'c.yaml')
      writeFileSync(config, 'mounts:\n  /ram:\n    vfs: ram\n')
      expect(await mirage(url, dir, 'create')).toBe(2)
      expect(await mirage(url, dir, 'create', config, '--template', 'base')).toBe(2)
      expect(seen).toHaveLength(1)
      expect(await mirage(url, dir, 'create', config, '--id', 'w2')).toBe(0)
      expect(JSON.parse(seen[1]?.body ?? '')).toMatchObject({ id: 'w2' })
    } finally {
      server.close()
    }
  })
})

describe('mirage workspace register-tools', () => {
  it('rebases paths and interpolates env, sending only the tools map', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-tools-'))
    tempDirs.push(dir)
    const file = join(dir, 'tools.yaml')
    writeFileSync(
      file,
      'tools:\n' +
        '  orders:\n' +
        '    source: {functions: ./orders.py}\n' +
        '    expose: {cli: shop, mcp: true, code_mode: false}\n' +
        '  catalog:\n' +
        '    source: {openapi: ./spec.yaml}\n' +
        "    config: {base_url: '${MIRAGE_CATALOG_URL}'}\n",
    )
    const { url, seen, server } = await fakeServer()
    try {
      const result = await runCli(['workspace', 'register-tools', file, '-w', 'a/b'], {
        MIRAGE_HOME: dir,
        MIRAGE_DAEMON_URL: url,
        MIRAGE_CATALOG_URL: 'https://example.com',
      })
      expect(result).toMatchObject({ code: 0, stdout: '' })
      expect(seen).toHaveLength(1)
      expect(seen[0]).toMatchObject({ method: 'POST', url: '/v1/workspaces/a%2Fb/tools' })
      expect(JSON.parse(seen[0]?.body ?? '')).toEqual({
        tools: {
          orders: {
            source: { functions: join(dir, 'orders.py') },
            expose: { cli: 'shop', mcp: true, code_mode: false },
          },
          catalog: {
            source: { openapi: join(dir, 'spec.yaml') },
            config: { base_url: 'https://example.com' },
          },
        },
      })
    } finally {
      server.close()
    }
  })

  it.each([
    ['mounts: {}', 'tools mapping'],
    ['tools: []', 'tools mapping'],
    ['tools: {}', 'tools mapping'],
    ['tools: {git: {source: {cli: git}}}\nmounts: {}', 'tools mapping'],
    ["tools: {api: {source: {mcp: '${MIRAGE_UNSET_URL}'}}}", 'MIRAGE_UNSET_URL'],
  ])('refuses %j before posting', async (text, message) => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-tools-'))
    tempDirs.push(dir)
    const file = join(dir, 'tools.yaml')
    writeFileSync(file, text)
    const { url, seen, server } = await fakeServer()
    try {
      const result = await runCli(['workspace', 'register-tools', file, '-w', 'demo'], {
        MIRAGE_HOME: dir,
        MIRAGE_DAEMON_URL: url,
        MIRAGE_UNSET_URL: undefined,
      })
      expect(result.code).toBe(2)
      expect(result.stderr).toContain(message)
      expect(seen).toEqual([])
    } finally {
      server.close()
    }
  })

  it('reports the current workspace’s refusal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-tools-'))
    tempDirs.push(dir)
    const file = join(dir, 'tools.json')
    writeFileSync(file, '{"tools":{"git":{"source":{"cli":"git"}}}}')
    const { url, seen, server } = await fakeServer()
    try {
      const result = await runCli(['workspace', 'register-tools', file], {
        MIRAGE_HOME: dir,
        MIRAGE_DAEMON_URL: url,
        MIRAGE_WORKSPACE: 'existing',
      })
      expect(result.code).toBe(2)
      expect(result.stderr).toContain('already installed')
      expect(seen[0]).toMatchObject({ method: 'POST', url: '/v1/workspaces/existing/tools' })
    } finally {
      server.close()
    }
  })
})

describe('mirage workspace snapshot and load', () => {
  it('write the tar here, put a key in the store, and upload a file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-snapshot-'))
    tempDirs.push(dir)
    const { url, seen, server } = await fakeServer()
    try {
      const out = join(dir, 'w.tar')
      const missing = join(dir, 'missing')
      const result = await runCli(['workspace', 'snapshot', 'w', out], {
        MIRAGE_HOME: dir,
        MIRAGE_DAEMON_URL: url,
        TMPDIR: missing,
        TEMP: missing,
        TMP: missing,
      })
      expect(result.code).toBe(0)
      expect(JSON.parse(result.stdout)).toEqual({ id: 'w', path: out, size: 4 })
      expect(readFileSync(out, 'utf8')).toBe('TA\0R')
      expect(seen[0]).toMatchObject({ method: 'GET', url: '/v1/workspaces/w/snapshot' })

      expect(await mirage(url, dir, 'snapshot', 'w', '--key', 'a.tar')).toBe(0)
      expect(seen[1]).toMatchObject({ method: 'POST', url: '/v1/workspaces/w/snapshot' })
      expect(JSON.parse(seen[1]?.body ?? '')).toEqual({ key: 'a.tar' })

      expect(await mirage(url, dir, 'load', out, '--id', 'w2')).toBe(0)
      expect(seen[2]?.type).toContain('multipart/form-data')
      expect(seen[2]?.body).toContain('{"id":"w2"}')
      expect(seen[2]?.body).toContain('name="snapshot"')
      expect(seen[2]?.body).toContain('TA\0R')

      const config = join(dir, 'c.yaml')
      writeFileSync(config, 'mounts:\n  /ram:\n    vfs: ram\n')
      expect(await mirage(url, dir, 'load', '--key', 'a.tar', config)).toBe(0)
      const body = JSON.parse(seen[3]?.body ?? '') as { key: string; override: unknown }
      expect(body.key).toBe('a.tar')
      expect(body.override).toMatchObject({ mounts: { '/ram': { vfs: 'ram' } } })
    } finally {
      server.close()
    }
  })

  it('replaces an existing snapshot only after receiving the full response', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-snapshot-'))
    tempDirs.push(dir)
    const { url, server } = await fakeServer()
    try {
      const out = join(dir, 'w.tar')
      const alias = join(dir, 'alias')
      writeFileSync(out, 'original', { mode: 0o600 })
      linkSync(out, alias)
      expect(await mirage(url, dir, 'snapshot', 'dropped', out)).toBe(1)
      expect(readFileSync(out, 'utf8')).toBe('original')
      expect(await mirage(url, dir, 'snapshot', 'w', out)).toBe(0)
      expect(readFileSync(alias, 'utf8')).toBe('TA\0R')
      expect(statSync(out).mode & 0o777).toBe(0o600)
    } finally {
      server.close()
    }
  })

  it('follows an output link in a read-only directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-snapshot-'))
    tempDirs.push(dir)
    const { url, server } = await fakeServer()
    try {
      const out = join(dir, 'w.tar')
      const alias = join(dir, 'alias')
      writeFileSync(out, 'old')
      symlinkSync(out, alias)
      chmodSync(dir, 0o500)
      expect(await mirage(url, dir, 'snapshot', 'w', alias)).toBe(0)
      expect(lstatSync(alias).isSymbolicLink()).toBe(true)
      expect(readFileSync(out, 'utf8')).toBe('TA\0R')
    } finally {
      chmodSync(dir, 0o700)
      server.close()
    }
  })

  it('refuse a file and a key together, or neither, with exit 2', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-snapshot-'))
    tempDirs.push(dir)
    const { url, seen, server } = await fakeServer()
    try {
      expect(await mirage(url, dir, 'snapshot', 'w')).toBe(2)
      expect(await mirage(url, dir, 'snapshot', 'w', join(dir, 'x.tar'), '--key', 'k')).toBe(2)
      const config = join(dir, 'c.yaml')
      writeFileSync(config, 'mounts: {}\n')
      expect(await mirage(url, dir, 'load', '--key', 'a.tar', config, config)).toBe(2)
      expect(seen).toEqual([])
    } finally {
      server.close()
    }
  })
})

describe('mirage workspace set-profile', () => {
  it('refuses a file that is not a YAML mapping with exit 2, before any request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-profile-'))
    tempDirs.push(dir)
    const { url, seen, server } = await fakeServer()
    try {
      const profile = join(dir, 'profile.yaml')
      for (const text of ['', 'null\n', 'false\n', '0\n', '[]\n', 'commands: [\n']) {
        writeFileSync(profile, text)
        expect(await mirage(url, dir, 'set-profile', 'w', 'reader', profile)).toBe(2)
      }
      expect(seen).toEqual([])
    } finally {
      server.close()
    }
  }, 60_000)
})

describe('mirage workspace delete', () => {
  it('names the workspace it deleted when the server answers with no body', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mirage-delete-'))
    tempDirs.push(home)
    const { url, seen, server } = await fakeServer()
    try {
      const { code, stdout } = await runCli(['workspace', 'delete', 'my-ws'], {
        MIRAGE_HOME: home,
        MIRAGE_DAEMON_URL: url,
      })
      expect(code).toBe(0)
      expect(seen[0]).toMatchObject({ method: 'DELETE', url: '/v1/workspaces/my-ws' })
      expect(JSON.parse(stdout)).toEqual({ items: [{ id: 'my-ws' }] })
    } finally {
      server.close()
    }
  })

  it('deletes every id given, goes on past a failure and exits 2', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mirage-delete-'))
    tempDirs.push(home)
    const { url, seen, server } = await fakeServer()
    try {
      const { code, stdout, stderr } = await runCli(['workspace', 'delete', 'a', 'missing', 'b'], {
        MIRAGE_HOME: home,
        MIRAGE_DAEMON_URL: url,
      })
      expect(code).toBe(2)
      expect(seen.map((s) => s.url)).toEqual([
        '/v1/workspaces/a',
        '/v1/workspaces/missing',
        '/v1/workspaces/b',
      ])
      expect(JSON.parse(stdout)).toEqual({ items: [{ id: 'a' }, { id: 'b' }] })
      expect(stderr).toBe('missing: error 404: no workspace missing\n')
    } finally {
      server.close()
    }
  })

  it('goes on past a dropped connection and counts a non-JSON answer as deleted', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mirage-delete-'))
    tempDirs.push(home)
    const { url, seen, server } = await fakeServer()
    try {
      const { code, stdout, stderr } = await runCli(
        ['workspace', 'delete', 'a', 'dropped', 'proxied', 'b'],
        { MIRAGE_HOME: home, MIRAGE_DAEMON_URL: url },
      )
      expect(code).toBe(2)
      expect(seen.map((s) => s.url)).toContain('/v1/workspaces/b')
      expect(JSON.parse(stdout)).toEqual({ items: [{ id: 'a' }, { id: 'proxied' }, { id: 'b' }] })
      expect(stderr).toMatch(/^dropped: fetch failed: .+\n$/)
    } finally {
      server.close()
    }
  })

  it('reports a redirect as a failure', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mirage-delete-'))
    tempDirs.push(home)
    const { url, server } = await fakeServer()
    try {
      const { code, stdout, stderr } = await runCli(['workspace', 'delete', 'a', 'moved'], {
        MIRAGE_HOME: home,
        MIRAGE_DAEMON_URL: url,
      })
      expect(code).toBe(2)
      expect(JSON.parse(stdout)).toEqual({ items: [{ id: 'a' }] })
      expect(stderr).toBe('moved: error 302: <html></html>\n')
    } finally {
      server.close()
    }
  })

  it('sends ten at once and keeps the given order', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mirage-delete-'))
    tempDirs.push(home)
    const ids = Array.from({ length: 12 }, (_, i) => `w${String(i)}`)
    const held = new Map<string, () => void>()
    let inFlight = 0
    let peak = 0
    const server = createServer((req, res) => {
      if (req.method !== 'DELETE') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}')
        return
      }
      const id = (req.url ?? '').split('/').at(-1) ?? ''
      inFlight += 1
      peak = Math.max(peak, inFlight)
      const answer = (): void => {
        inFlight -= 1
        res.writeHead(204).end()
      }
      if (Number(id.slice(1)) >= 10) {
        answer()
        if (id === 'w11') held.get('w0')?.()
        return
      }
      held.set(id, answer)
      if (held.size === 10) for (const [k, release] of held) if (k !== 'w0') release()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    try {
      const { code, stdout } = await runCli(['workspace', 'delete', ...ids], {
        MIRAGE_HOME: home,
        MIRAGE_DAEMON_URL: url,
      })
      expect(code).toBe(0)
      expect(peak).toBe(10)
      expect(JSON.parse(stdout)).toEqual({ items: ids.map((id) => ({ id })) })
    } finally {
      server.close()
    }
  })
})

describe('mirage workspace logs', () => {
  it.each([false, true])('uses the console contract with jsonl=%s', async (jsonl) => {
    const home = mkdtempSync(join(tmpdir(), 'mirage-logs-'))
    tempDirs.push(home)
    const { url, seen, server } = await fakeServer()
    try {
      const { code, stdout, stderr } = await runCli(
        [
          'workspace',
          'logs',
          '-w',
          'w',
          '-s',
          's1',
          '--limit',
          '2',
          '--after',
          'opaque',
          ...(jsonl ? ['--jsonl'] : []),
        ],
        { MIRAGE_HOME: home, MIRAGE_DAEMON_URL: url },
      )
      expect(stderr).toBe('')
      expect(code).toBe(0)
      expect(seen[0]?.url).toBe(
        `/v1/workspaces/w/logs?limit=2&session=s1&after=opaque${jsonl ? '&format=jsonl' : ''}`,
      )
      if (jsonl) expect(stdout).toBe('{"type":"command","command":"echo hi"}\n')
      else expect(JSON.parse(stdout)).toEqual({ items: [], next: 'cursor' })
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error === undefined) resolve()
          else reject(error)
        }),
      )
    }
  })
})

// A list route answers `{items}`; the command prints the items, as it
// printed the bare array before.
describe('mirage workspace list commands', () => {
  it('print the items they were answered', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-lists-'))
    tempDirs.push(dir)
    const { url, server } = await fakeServer()
    try {
      for (const args of [
        ['list'],
        ['list-asks', '-w', 'w'],
        ['list-lines', '-w', 'w'],
        ['list-jobs', '-w', 'w'],
        ['list-processes', '-w', 'w'],
        ['list-machines', '-w', 'w'],
        ['session', 'list', '-w', 'w'],
      ]) {
        const { code, stdout } = await runCli(['workspace', ...args], {
          MIRAGE_WORKSPACE: '',
          MIRAGE_HOME: dir,
          MIRAGE_DAEMON_URL: url,
        })
        expect(code, args.join(' ')).toBe(0)
        expect(JSON.parse(stdout), args.join(' ')).toEqual(ROWS)
      }
    } finally {
      server.close()
    }
  })
})

// Each record list asks its route for the filters its options name, and
// leaves out the ones not given.
describe('mirage workspace list-lines, list-jobs and list-processes', () => {
  it('ask for what their options name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-records-'))
    tempDirs.push(dir)
    const { url, seen, server } = await fakeServer()
    try {
      expect(await mirage(url, dir, 'list-lines', '-w', 'w', '--state', 'running')).toBe(0)
      expect(await mirage(url, dir, 'list-jobs', '-w', 'w', '-s', 's1')).toBe(0)
      expect(await mirage(url, dir, 'list-jobs', '--workspace', 'w', '--line', 'line_1')).toBe(0)
      expect(
        await mirage(
          url,
          dir,
          'list-processes',
          '-w',
          'w',
          '--line',
          'line_1',
          '--state',
          'exited',
        ),
      ).toBe(0)
      expect(
        await mirage(
          url,
          dir,
          'list-processes',
          '-w',
          'w',
          '--session',
          's1',
          '--job',
          'j1',
          '--machine',
          'docker:t',
        ),
      ).toBe(0)
      expect(await mirage(url, dir, 'list-machines', '-w', 'w')).toBe(0)
      expect(await mirage(url, dir, 'doctor', '-w', 'w')).toBe(0)
      expect(await mirage(url, dir, 'doctor', '-w', 'w', '--machine', 'docker:t')).toBe(0)
      expect(seen.map((s) => [s.method, s.url])).toEqual([
        ['GET', '/v1/workspaces/w/lines?state=running'],
        ['GET', '/v1/workspaces/w/jobs?session_id=s1'],
        ['GET', '/v1/workspaces/w/jobs?line_id=line_1'],
        ['GET', '/v1/workspaces/w/processes?state=exited&line_id=line_1'],
        ['GET', '/v1/workspaces/w/processes?session_id=s1&job_id=j1&machine=docker%3At'],
        ['GET', '/v1/workspaces/w/machines'],
        ['GET', '/v1/workspaces/w/doctor'],
        ['GET', '/v1/workspaces/w/doctor?machine=docker%3At'],
      ])
    } finally {
      server.close()
    }
  })

  it('read the current workspace, and take no workspace operand', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-records-'))
    tempDirs.push(dir)
    const { url, seen, server } = await fakeServer()
    try {
      for (const verb of ['list-lines', 'list-jobs', 'list-processes', 'list-machines']) {
        expect(await mirage(url, dir, verb)).toBe(2)
        expect(await mirage(url, dir, verb, 'w')).toBe(2)
        expect(await mirage(url, dir, verb, '--workspace_id', 'w')).toBe(2)
      }
      expect(seen).toEqual([])
      const current = { MIRAGE_WORKSPACE: 'cur' }
      for (const verb of ['list-lines', 'list-jobs', 'list-processes', 'list-machines'])
        expect(await mirageWith(current, url, dir, verb)).toBe(0)
      expect(seen.map((s) => s.url)).toEqual([
        '/v1/workspaces/cur/lines',
        '/v1/workspaces/cur/jobs',
        '/v1/workspaces/cur/processes',
        '/v1/workspaces/cur/machines',
      ])
    } finally {
      server.close()
    }
  }, 60_000)
})

interface Call {
  method: string
  url: string
  body: string
}

/**
 * A server double that answers each `METHOD /path` it is given (a string
 * as Markdown, anything else as JSON) and 404s the rest, keeping every
 * request but the health check.
 */
async function answering(
  routes: Record<string, unknown>,
): Promise<{ url: string; calls: Call[]; server: Server }> {
  const calls: Call[] = []
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const url = req.url ?? ''
      if (url === '/v1/health') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}')
        return
      }
      const method = req.method ?? ''
      calls.push({ method, url, body: Buffer.concat(chunks).toString() })
      const answer = routes[`${method} ${url.split('?')[0] ?? ''}`]
      if (answer === undefined) {
        res
          .writeHead(404, { 'content-type': 'application/json' })
          .end('{"error":{"code":"not_found","message":"no route"}}')
      } else if (typeof answer === 'string') {
        res.writeHead(200, { 'content-type': 'text/markdown' }).end(answer)
      } else {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${String(port)}`, calls, server }
}

const DETAIL = {
  id: 'w',
  status: 'running',
  created_at: '2026-01-01T00:00:00Z',
  mounts: [{ prefix: '/data', vfs: 'ram', mode: 'write' }],
  sessions: [{ session_id: 'default', cwd: '/' }],
  internals: { cache_bytes: 10, cache_entries: null, history_length: 2, in_flight_jobs: 0 },
}
const ASK = {
  id: 'a1',
  session_id: 's1',
  command: 'rm',
  argv: ['-rf', '/data'],
  cwd: '/',
  paths: ['/data'],
  reason: 'deletes data',
  outcome: null,
  scope: 'session',
  note: '',
}
const ROUTES: Record<string, unknown> = {
  'GET /v1/workspaces': { items: [{ id: 'w', status: 'running' }] },
  'GET /v1/workspaces/w': DETAIL,
  'POST /v1/workspaces/w/stop': { id: 'w' },
  'POST /v1/workspaces/w/start': { id: 'w' },
  'POST /v1/workspaces/w/clone': { ...DETAIL, id: 'w3' },
  'PUT /v1/workspaces/w/profiles/reader': { name: 'reader' },
  'POST /v1/workspaces/w/asks/a1': ASK,
  'GET /v1/workspaces/w/asks': { items: [ASK] },
  'GET /v1/workspaces/w/logs': {
    items: [
      { id: 'c1', command: 'echo a\necho b', started_at: '2026-01-01T10:00:00Z', exit_code: 0 },
    ],
    next: 'cur',
  },
  'GET /v1/workspaces/w/lines': {
    items: [{ id: 'l1', session_id: 's1', command: 'sleep 9', state: 'running', exit: null }],
  },
  'GET /v1/workspaces/w/jobs': {
    items: [
      { id: 'j1', number: 1, pid: null, session_id: 's1', command: 'make', state: 'done', exit: 0 },
    ],
  },
  'GET /v1/workspaces/w/processes': {
    items: [
      {
        pid: 7,
        parent: null,
        machine: { type: 'docker', name: 't', id: 'docker:t' },
        session_id: 's1',
        command: 'python3 a.py',
        state: 'exited',
        exit: 1,
      },
    ],
  },
  'GET /v1/workspaces/w/machines': {
    items: [{ type: 'docker', name: 't', id: 'docker:t', state: 'running' }],
  },
  'GET /v1/workspaces/w/doctor': {
    items: [
      { machine: 'docker:t', check: 'fuse', state: 'broken', detail: 'no device', fix: 'restart' },
      { machine: 'docker:t', check: 'disk', state: 'ok', detail: 'fine', fix: null },
    ],
  },
  'GET /v1/workspaces/w/vfs-md': '# vfs\n',
  'GET /v1/workspaces/w/sessions/s1/skill-md': '# skill\n',
  'PUT /v1/workspaces/w/vfs-md': {},
  'POST /v1/workspaces': {
    outcome: 'deny',
    reason: 'no disk mounts',
    answers: [{ kind: 'deny', reason: 'no disk mounts', policy: 'NoDisk' }],
  },
  'DELETE /v1/workspaces/w': {},
  'DELETE /v1/workspaces/v': {},
  'GET /v1/workspaces/w/snapshot': 'TAR',
  'POST /v1/workspaces/w/snapshot': { id: 'w', key: 'a.tar', size: 3 },
}

async function withAnswering(
  run: (mirage: (args: string[], tty?: boolean) => Promise<CliRun>, calls: Call[]) => Promise<void>,
  routes: Record<string, unknown> = ROUTES,
): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'mirage-verbs-'))
  tempDirs.push(home)
  const { url, calls, server } = await answering(routes)
  try {
    await run(
      (args, tty = false) =>
        runCli(
          ['workspace', ...args],
          { MIRAGE_WORKSPACE: '', MIRAGE_CONTEXT: '', MIRAGE_HOME: home, MIRAGE_DAEMON_URL: url },
          { tty },
        ),
      calls,
    )
  } finally {
    server.close()
  }
}

describe('mirage workspace get, stop, start and clone', () => {
  it('send their routes and print the answers', async () => {
    await withAnswering(async (mirage, calls) => {
      expect(JSON.parse((await mirage(['get', 'w'])).stdout)).toEqual(DETAIL)
      expect((await mirage(['get', 'w', '--verbose'])).code).toBe(0)
      expect(JSON.parse((await mirage(['stop', 'w'])).stdout)).toEqual({ id: 'w' })
      expect(JSON.parse((await mirage(['start', 'w'])).stdout)).toEqual({ id: 'w' })
      expect(JSON.parse((await mirage(['clone', 'w'])).stdout)).toMatchObject({ id: 'w3' })
      expect((await mirage(['clone', 'w', '--id', 'w3'])).code).toBe(0)
      expect(calls.map((c) => `${c.method} ${c.url} ${c.body}`)).toEqual([
        'GET /v1/workspaces/w ',
        'GET /v1/workspaces/w?verbose=true ',
        'POST /v1/workspaces/w/stop ',
        'POST /v1/workspaces/w/start ',
        'POST /v1/workspaces/w/clone {}',
        'POST /v1/workspaces/w/clone {"id":"w3"}',
      ])
    })
  })

  it('exit 2 with the message of an error answer', async () => {
    await withAnswering(async (mirage) => {
      const r = await mirage(['get', 'nope'])
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('no route')
    })
  })
})

describe('mirage workspace set-profile', () => {
  it('sends the profile document with its scripts made absolute', async () => {
    await withAnswering(async (mirage, calls) => {
      const dir = mkdtempSync(join(tmpdir(), 'mirage-profile-'))
      tempDirs.push(dir)
      const profile = join(dir, 'reader.yaml')
      writeFileSync(profile, 'policy:\n  pre_command:\n    - script: ./guard.py\n')
      expect((await mirage(['set-profile', 'w', 'reader', profile])).code).toBe(0)
      expect(calls[0]).toMatchObject({ method: 'PUT', url: '/v1/workspaces/w/profiles/reader' })
      expect(JSON.parse(calls[0]?.body ?? '')).toEqual({
        policy: { pre_command: [{ script: join(dir, 'guard.py') }] },
      })
      const missing = await mirage(['set-profile', 'w', 'reader', join(dir, 'gone.yaml')])
      expect(missing.code).toBe(2)
      expect(missing.stderr).toContain('profile file not found')
    })
  })
})

describe('mirage workspace allow, deny and list-asks', () => {
  it('answer an ask and list the asks their filters name', async () => {
    await withAnswering(async (mirage, calls) => {
      expect((await mirage(['allow', 'w', 'a1', '--scope', 'session', '--note', 'ok'])).code).toBe(
        0,
      )
      expect((await mirage(['deny', 'w', 'a1'])).code).toBe(0)
      expect((await mirage(['list-asks', '-w', 'w', '-s', 's1', '--all'])).code).toBe(0)
      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ['POST', '/v1/workspaces/w/asks/a1'],
        ['POST', '/v1/workspaces/w/asks/a1'],
        ['GET', '/v1/workspaces/w/asks?session_id=s1&all=true'],
      ])
      expect(JSON.parse(calls[0]?.body ?? '')).toEqual({
        answer: 'allow',
        scope: 'session',
        note: 'ok',
      })
      expect(JSON.parse(calls[1]?.body ?? '')).toEqual({ answer: 'deny', note: '' })
    })
  })
})

describe('mirage workspace vfs-md and skill-md', () => {
  it('print the Markdown, expose it at a path, or refuse a profile beside a path', async () => {
    await withAnswering(async (mirage, calls) => {
      expect((await mirage(['vfs-md', 'w'])).stdout).toBe('# vfs\n')
      expect((await mirage(['skill-md', 'w', '--session', 's1'])).stdout).toBe('# skill\n')
      expect((await mirage(['vfs-md', 'w', '--profile', 'reader'])).stdout).toBe('# vfs\n')
      expect(await mirage(['vfs-md', 'w', '--path', '/VFS.md'])).toMatchObject({
        code: 0,
        stdout: '',
      })
      expect(calls.map((c) => `${c.method} ${c.url} ${c.body}`)).toEqual([
        'GET /v1/workspaces/w/vfs-md ',
        'GET /v1/workspaces/w/sessions/s1/skill-md ',
        'GET /v1/workspaces/w/vfs-md?profile=reader ',
        'PUT /v1/workspaces/w/vfs-md {"path":"/VFS.md"}',
      ])
      expect((await mirage(['vfs-md', 'w', '--profile', 'p', '--path', '/x'])).code).toBe(2)
      expect((await mirage(['skill-md', 'nope'])).code).toBe(2)
    })
  })
})

describe('the workspace commands on a terminal', () => {
  it('print tables and lines a person reads', async () => {
    await withAnswering(async (mirage) => {
      const out = async (...args: string[]): Promise<string> => (await mirage(args, true)).stdout
      expect(await out('list')).toBe('ID  STATUS\nw   running\n')
      const detail = await out('get', 'w')
      expect(detail).toContain('ID:        w\nStatus:    running\nCreated:   ')
      expect(detail).toContain('Mounts:\n  PREFIX  VFS  MODE\n  /data   ram  write\n')
      expect(detail).toContain('Sessions:\n  SESSION  CWD\n  default  /\n')
      expect(detail).toContain('  cache_entries    n/a (not tracked)\n')
      expect(await out('stop', 'w')).toBe('Stopped workspace w.\n')
      expect(await out('start', 'w')).toBe('Started workspace w.\n')
      expect(await out('allow', 'w', 'a1')).toBe('Allowed a1 (session).\n')
      expect(await out('deny', 'w', 'a1')).toBe('Denied a1.\n')
      expect(await out('logs', '-w', 'w')).toBe(
        'TIME                 EXIT  COMMAND\n' +
          '2026-01-01 10:00:00  0     echo a\\necho b\nNext page: --after cur\n',
      )
      expect(await out('list-asks', '-w', 'w')).toContain('a1  s1       rm -rf /data  pending')
      expect(await out('list-lines', '-w', 'w')).toContain('l1  s1       running  -     sleep 9')
      expect(await out('list-jobs', '-w', 'w')).toContain(
        'j1  %1   -    s1       done   0     make',
      )
      expect(await out('list-processes', '-w', 'w')).toContain(
        '7    0     docker:t  s1       exited  1     python3 a.py',
      )
      expect(await out('list-machines', '-w', 'w')).toContain('docker:t  docker:t  running')
      expect(await out('doctor', '-w', 'w')).toBe(
        'MACHINE   CHECK  STATE   DETAIL\n' +
          'docker:t  fuse   broken  no device\n' +
          '  fix: restart\n' +
          'docker:t  disk   ok      fine\n',
      )
      const dir = mkdtempSync(join(tmpdir(), 'mirage-terminal-'))
      tempDirs.push(dir)
      const config = join(dir, 'ws.yaml')
      writeFileSync(config, 'mounts:\n  /:\n    vfs: ram\n')
      expect(await out('create', config, '--explain')).toBe(
        '[deny: no disk mounts]\n  NoDisk: deny: no disk mounts\n',
      )
      expect(await out('delete', 'w')).toBe('Deleted workspace w.\n')
      expect(await out('delete', 'w', 'v')).toBe('Deleted workspace w.\nDeleted workspace v.\n')
      const tar = join(dir, 'w.tar')
      expect(await out('snapshot', 'w', tar)).toBe(`Snapshot w -> ${tar} (3 bytes).\n`)
      expect(readFileSync(tar, 'utf-8')).toBe('TAR')
      expect(await out('snapshot', 'w', '--key', 'a.tar')).toBe('Snapshot w -> a.tar (3 bytes).\n')
    })
  })

  it('print a bare workspace and an explanation with no reason', async () => {
    const bare = {
      id: 'bare',
      status: 'stopped',
      created_at: '2026-01-01T00:00:00Z',
      mounts: [],
      sessions: [],
      internals: null,
    }
    const allowed = { outcome: 'allow', reason: '', answers: [] }
    const routes = { 'GET /v1/workspaces/bare': bare, 'POST /v1/workspaces': allowed }
    await withAnswering(async (mirage) => {
      const detail = (await mirage(['get', 'bare'], true)).stdout
      expect(detail).toMatch(/^ID: {8}bare\nStatus: {4}stopped\nCreated: {3}\S+ ago\n$/)
      const dir = mkdtempSync(join(tmpdir(), 'mirage-terminal-'))
      tempDirs.push(dir)
      const config = join(dir, 'ws.yaml')
      writeFileSync(config, 'mounts:\n  /:\n    vfs: ram\n')
      expect((await mirage(['create', config, '--explain'], true)).stdout).toBe('[allow]\n')
    }, routes)
  })

  it('say a list is empty', async () => {
    const none = { items: [] }
    const empty = {
      'GET /v1/workspaces': none,
      'GET /v1/workspaces/w/logs': { items: [], next: null },
      'GET /v1/workspaces/w/asks': none,
      'GET /v1/workspaces/w/lines': none,
      'GET /v1/workspaces/w/jobs': none,
      'GET /v1/workspaces/w/processes': none,
      'GET /v1/workspaces/w/machines': none,
      'GET /v1/workspaces/w/doctor': none,
    }
    await withAnswering(async (mirage) => {
      const out = async (...args: string[]): Promise<string> => (await mirage(args, true)).stdout
      expect(await out('list')).toBe('No workspaces.\n')
      expect(await out('logs', '-w', 'w')).toBe('No logs.\n')
      expect(await out('list-asks', '-w', 'w')).toBe('No asks.\n')
      expect(await out('list-lines', '-w', 'w')).toBe('No lines.\n')
      expect(await out('list-jobs', '-w', 'w')).toBe('No jobs.\n')
      expect(await out('list-processes', '-w', 'w')).toBe('No processes.\n')
      expect(await out('list-machines', '-w', 'w')).toBe('No machines.\n')
      expect(await out('doctor', '-w', 'w')).toBe('No machines.\n')
    }, empty)
  })
})

describe('mirage workspace load and snapshot refusals', () => {
  it('refuse no file, a missing one, a config they cannot read and an error answer', async () => {
    await withAnswering(async (mirage, calls) => {
      const dir = mkdtempSync(join(tmpdir(), 'mirage-load-'))
      tempDirs.push(dir)
      const bad = join(dir, 'bad.yaml')
      writeFileSync(bad, 'mounts: [\n')
      const list = join(dir, 'list.yaml')
      writeFileSync(list, '- a\n')
      const refusals: [string[], string][] = [
        [['load'], 'load takes a FILE (or --key) and an optional CONFIG'],
        [['load', join(dir, 'missing.tar')], 'file not found'],
        [['load', '--key', 'a.tar', join(dir, 'missing.yaml')], 'file not found'],
        [['load', '--key', 'a.tar', bad], 'invalid config YAML/JSON at'],
        [['load', '--key', 'a.tar', list], 'config source must be a mapping'],
      ]
      for (const [args, message] of refusals) {
        const r = await mirage(args)
        expect(r.code).toBe(2)
        expect(r.stderr).toContain(message)
      }
      expect(calls).toEqual([])
      const gone = await mirage(['snapshot', 'nope', join(dir, 'out.tar')])
      expect(gone.code).toBe(2)
      expect(gone.stderr).toContain('no route')
    })
  })
})
