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

import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import { type AddressInfo, Server as TcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ContextError,
  LoginError,
  checkName,
  contextNames,
  currentName,
  loginPath,
  readContext,
  readCurrent,
  readLogin,
  writeContext,
  writeCurrent,
  writeLogin,
  type Login,
} from './credentials.ts'
import { runCli } from '../tests/fixtures/run_cli.ts'
import {
  browserLogin,
  metadataUrl,
  pickTeam,
  registerLoginCommands,
  teamsOf,
  tokenLogin,
} from './login.ts'
import { buildProgram } from './main.ts'
import { loadDaemonSettings, localUrl, resolveWorkspace } from './settings.ts'

const CLIENT_ID = 'client_cli'

function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${part({ alg: 'RS256' })}.${part(claims)}.sig`
}

/**
 * A Mirage server's login metadata and a Clerk-shaped issuer, on one
 * port: the authorize step acts as an already signed-in user.
 */
class FakeClerk {
  url = ''
  readonly codes = new Map<string, Record<string, string>>()
  private server: Server | undefined

  /**
   * `resource` replaces the server's login metadata, `metaStatus` is the
   * issuer metadata's status, `tokenEndpoint` the endpoint it names, and
   * `refuseCode` makes the issuer refuse every code.
   */
  constructor(
    readonly opts: {
      publishes?: boolean
      deny?: boolean
      issuer?: string
      resource?: unknown
      metaStatus?: number
      tokenEndpoint?: string
      refuseCode?: boolean
    } = {},
  ) {}

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      const reply = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
        res.end(JSON.stringify(body))
      }
      const parts = new URL(req.url ?? '/', this.url)
      const query = Object.fromEntries(parts.searchParams)
      if (req.method === 'POST') {
        let raw = ''
        req.on('data', (chunk: Buffer) => (raw += chunk.toString()))
        req.on('end', () => {
          const form = Object.fromEntries(new URLSearchParams(raw))
          const asked = this.codes.get(form.code ?? '')
          this.codes.delete(form.code ?? '')
          const proof = createHash('sha256')
            .update(form.code_verifier ?? '')
            .digest('base64url')
          if (
            this.opts.refuseCode === true ||
            asked === undefined ||
            form.grant_type !== 'authorization_code' ||
            form.client_id !== asked.client_id ||
            form.redirect_uri !== asked.redirect_uri ||
            asked.code_challenge_method !== 'S256' ||
            proof !== asked.code_challenge
          ) {
            reply(400, { error: 'invalid_grant' })
            return
          }
          reply(200, {
            access_token: jwt({ sub: 'user_alice' }),
            refresh_token: 'r1',
            expires_in: 86400,
            token_type: 'Bearer',
          })
        })
        return
      }
      if (parts.pathname === '/.well-known/oauth-protected-resource') {
        if (this.opts.publishes === false) {
          reply(404, { error: { code: 'not_found', message: 'no login' } })
          return
        }
        reply(
          200,
          this.opts.resource ?? {
            resource: this.url,
            authorization_servers: [this.url],
            client_id: CLIENT_ID,
          },
        )
      } else if (parts.pathname === '/.well-known/oauth-authorization-server') {
        reply(this.opts.metaStatus ?? 200, {
          issuer: this.opts.issuer ?? this.url,
          authorization_endpoint: `${this.url}/oauth/authorize`,
          token_endpoint: this.opts.tokenEndpoint ?? `${this.url}/oauth/token`,
        })
      } else if (parts.pathname === '/oauth/authorize') {
        const answer = new URLSearchParams({ state: query.state ?? '' })
        if (this.opts.deny === true) {
          answer.set('error', 'access_denied')
        } else {
          const code = `code${String(this.codes.size)}`
          this.codes.set(code, query)
          answer.set('code', code)
        }
        reply(302, {}, { Location: `${query.redirect_uri ?? ''}?${answer.toString()}` })
      } else if (parts.pathname === '/v1/workspaces') {
        const status: Record<string, number> = { 'Bearer good': 200, 'Bearer boom': 500 }
        reply(status[req.headers.authorization ?? ''] ?? 401, [])
      } else {
        reply(404, {})
      }
    })
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve))
    this.url = `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`
    return this
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections()
    await new Promise((resolve) => this.server?.close(resolve))
  }
}

/**
 * A server out of reach that keeps its port: it drops every connection as
 * it opens. A stopped server's port can go to the next server a test
 * starts, which would then answer in its place.
 */
class Unreachable {
  url = ''
  private readonly server = new TcpServer((socket) => socket.destroy())

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    this.url = `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`
    return this
  }

  async stop(): Promise<void> {
    await new Promise((resolve) => this.server.close(resolve))
  }
}

async function run(args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  let stdout = ''
  let stderr = ''
  let exitCode = 0
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdout += String(chunk)
    return true
  })
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderr += String(chunk)
    return true
  })
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exitCode = code ?? 0
    throw new Error('__exit__')
  }) as never)
  const program = new Command()
  program.exitOverride()
  registerLoginCommands(program)
  try {
    await program.parseAsync(['node', 'mirage', ...args])
  } catch (e) {
    if (!(e instanceof Error) || e.message !== '__exit__') throw e
  } finally {
    outSpy.mockRestore()
    errSpy.mockRestore()
    exitSpy.mockRestore()
  }
  return { stdout, stderr, exitCode }
}

describe('mirage login', () => {
  let dir: string
  let clerk: FakeClerk

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mirage-login-'))
    const browser = join(dir, 'browser')
    // A browser where the user is already signed in: it follows the
    // issuer's redirect back to the CLI, and notes what it opened.
    writeFileSync(
      browser,
      `#!${process.execPath}\n` +
        `require('node:fs').appendFileSync(${JSON.stringify(join(dir, 'opened'))}, process.argv[2] + '\\n')\n` +
        'fetch(process.argv[2]).then((r) => process.exit(r.ok ? 0 : 1))\n',
    )
    chmodSync(browser, 0o755)
    vi.stubEnv('BROWSER', browser)
    vi.stubEnv('MIRAGE_HOME', dir)
    vi.stubEnv('MIRAGE_TOKEN', undefined)
    clerk = await new FakeClerk().start()
    vi.stubEnv('MIRAGE_DAEMON_URL', clerk.url)
  })

  afterEach(async () => {
    await clerk.stop()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  })

  function opened(): string[] {
    try {
      return readFileSync(join(dir, 'opened'), 'utf-8').trim().split('\n')
    } catch {
      return []
    }
  }

  it('signs in with PKCE and keeps the tokens', async () => {
    const login = await browserLogin(clerk.url)
    expect(login?.url).toBe(clerk.url)
    expect(login?.refresh_token).toBe('r1')
    expect(login?.client_id).toBe(CLIENT_ID)
    expect(login?.token_endpoint).toBe(`${clerk.url}/oauth/token`)
    expect((login?.expires_at ?? 0) - (login?.logged_in_at ?? 0)).toBeCloseTo(86400)
    const sent = new URL(opened()[0] ?? '').searchParams
    expect(sent.get('scope')).toBe('profile email offline_access')
    expect(sent.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
  })

  it('turns away a callback with another state', async () => {
    const forger = join(dir, 'forger')
    writeFileSync(
      forger,
      `#!${process.execPath}\n` +
        'const back = new URL(process.argv[2]).searchParams.get("redirect_uri")\n' +
        'fetch(back + "?code=forged&state=other").then(async (r) => {\n' +
        `  require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'forged'))}, String(r.status))\n` +
        '  const done = await fetch(process.argv[2])\n' +
        '  process.exit(done.ok ? 0 : 1)\n' +
        '})\n',
    )
    chmodSync(forger, 0o755)
    vi.stubEnv('BROWSER', forger)
    const login = await browserLogin(clerk.url)
    expect(readFileSync(join(dir, 'forged'), 'utf-8')).toBe('404')
    expect(login?.refresh_token).toBe('r1')
  })

  it('needs no login on a server that publishes none', async () => {
    const quiet = await new FakeClerk({ publishes: false }).start()
    try {
      expect(await browserLogin(quiet.url)).toBeNull()
    } finally {
      await quiet.stop()
    }
    expect(opened()).toEqual([])
  })

  it('needs no login on a local server that is down', async () => {
    const down = await new FakeClerk().start()
    await down.stop()
    expect(await browserLogin(down.url)).toBeNull()
  })

  it('fails when the user turns it down', async () => {
    const denying = await new FakeClerk({ deny: true }).start()
    try {
      await expect(browserLogin(denying.url)).rejects.toThrow(/access_denied/)
    } finally {
      await denying.stop()
    }
  })

  it('refuses metadata naming another issuer', async () => {
    const other = await new FakeClerk({ issuer: 'https://elsewhere.test' }).start()
    try {
      await expect(browserLogin(other.url)).rejects.toThrow(/another issuer/)
    } finally {
      await other.stop()
    }
    expect(opened()).toEqual([])
  })

  it('names what failed on the way to a login', async () => {
    const down = await new Unreachable().start()
    const cases: [ConstructorParameters<typeof FakeClerk>[0], RegExp][] = [
      [{ resource: {} }, /published no issuer to log in through/],
      [
        { resource: { authorization_servers: [down.url], client_id: CLIENT_ID } },
        /could not reach http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-authorization-server/,
      ],
      [{ metaStatus: 500 }, /oauth-authorization-server answered 500/],
      [{ tokenEndpoint: `${down.url}/oauth/token` }, /could not reach the issuer/],
      [{ refuseCode: true }, /the issuer refused the code: invalid_grant/],
    ]
    try {
      for (const [opts, message] of cases) {
        const fake = await new FakeClerk(opts).start()
        try {
          await expect(browserLogin(fake.url)).rejects.toThrow(message)
        } finally {
          await fake.stop()
        }
      }
    } finally {
      await down.stop()
    }
  })

  it('cannot reach a remote server', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'))
    await expect(browserLogin('https://mirage.example')).rejects.toThrow(
      /could not reach https:\/\/mirage\.example/,
    )
    await expect(tokenLogin('https://mirage.example', 'good')).rejects.toThrow(
      /could not reach https:\/\/mirage\.example/,
    )
  })

  it('names a remote login after its host, with no team when /v1/me is out of reach', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const target = input instanceof Request ? input.url : String(input)
      if (target.endsWith('/v1/workspaces')) return Promise.resolve(new Response('[]'))
      return Promise.reject(new TypeError('fetch failed'))
    })
    const done = await run(['login', 'https://Mirage.Example:8443/', '--token', 'good'])
    expect(done.exitCode).toBe(0)
    expect(readContext('mirage.example')).toEqual({
      url: 'https://Mirage.Example:8443',
      team: null,
    })
  })

  it('puts the well-known path before the issuer path', () => {
    expect(metadataUrl('https://clerk.example.com')).toBe(
      'https://clerk.example.com/.well-known/oauth-authorization-server',
    )
    expect(metadataUrl('https://auth.example.com/tenant/')).toBe(
      'https://auth.example.com/.well-known/oauth-authorization-server/tenant',
    )
  })

  it('keeps a pasted token once the server takes it', async () => {
    const login = await tokenLogin(clerk.url, 'good')
    expect(login.access_token).toBe('good')
    expect(login.refresh_token).toBeNull()
    await expect(tokenLogin(clerk.url, 'bad')).rejects.toThrow(LoginError)
    await expect(tokenLogin(clerk.url, 'boom')).rejects.toThrow(/answered 500/)
  })

  it('reads a dash token from stdin', async () => {
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(
      Readable.from([Buffer.from('good\n')]) as unknown as typeof process.stdin,
    )
    const done = await run(['login', clerk.url, '--token', '-'])
    expect(done.exitCode).toBe(0)
    expect(readLogin()?.access_token).toBe('good')
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(
      Readable.from([]) as unknown as typeof process.stdin,
    )
    const empty = await run(['login', clerk.url, '--token', '-'])
    expect(empty.exitCode).toBe(1)
    expect(empty.stderr).toContain('no token on stdin')
  })

  it('logs in, says who, and logs out', async () => {
    const done = await run(['login', clerk.url])
    expect(done.exitCode).toBe(0)
    expect(done.stdout).toContain(`Logged in to ${clerk.url} as user_alice.`)
    expect(readLogin()?.refresh_token).toBe('r1')
    const who = await run(['whoami'])
    expect(who.exitCode).toBe(0)
    expect(JSON.parse(who.stdout)).toMatchObject({ context: 'local', user: 'user_alice' })
    const out = await run(['logout'])
    expect(out.stdout).toBe(`Logged out of ${clerk.url}.\n`)
    expect(readLogin()).toBeNull()
    const after = await run(['whoami'])
    expect(after.exitCode).toBe(0)
    expect((JSON.parse(after.stdout) as { user: string | null }).user).toBeNull()
  })

  it('whoami ignores a login for another server', async () => {
    writeLogin({ ...(await tokenLogin(clerk.url, 'good')), url: 'https://elsewhere.test' })
    const who = await run(['whoami'])
    expect(who.exitCode).toBe(0)
    expect((JSON.parse(who.stdout) as { user: string | null }).user).toBeNull()
  })

  it('says so on a server without a login', async () => {
    const quiet = await new FakeClerk({ publishes: false }).start()
    vi.stubEnv('MIRAGE_DAEMON_URL', quiet.url)
    writeLogin({ ...(await tokenLogin(clerk.url, 'good')), url: quiet.url }, loginPath('local'))
    try {
      const done = await run(['login', quiet.url])
      expect(done.exitCode).toBe(0)
      expect(done.stdout).toContain('publishes no login')
    } finally {
      await quiet.stop()
    }
    expect(existsSync(loginPath('local'))).toBe(false)
  })
})

function stored(url: string, token = 'from-login'): Login {
  return {
    url,
    access_token: token,
    logged_in_at: Date.now() / 1000,
    refresh_token: null,
    expires_at: null,
    client_id: null,
    token_endpoint: null,
  }
}

async function runProgram(
  args: string[],
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  let stdout = ''
  let stderr = ''
  let exitCode = 0
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdout += String(chunk)
    return true
  })
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderr += String(chunk)
    return true
  })
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exitCode = code ?? 0
    throw new Error('__exit__')
  }) as never)
  try {
    await buildProgram().exitOverride().parseAsync(args, { from: 'user' })
  } catch (e) {
    if (e instanceof ContextError) {
      stderr += e.message
      exitCode = 2
    } else if (!(e instanceof Error) || e.message !== '__exit__') throw e
  } finally {
    outSpy.mockRestore()
    errSpy.mockRestore()
    exitSpy.mockRestore()
  }
  return { stdout, stderr, exitCode }
}

describe('contexts', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mirage-context-'))
    vi.stubEnv('MIRAGE_HOME', dir)
    for (const name of [
      'MIRAGE_CONTEXT',
      'MIRAGE_WORKSPACE',
      'MIRAGE_DAEMON_URL',
      'MIRAGE_DAEMON_PORT',
      'MIRAGE_TOKEN',
    ]) {
      vi.stubEnv(name, undefined)
    }
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  it('has only local, current, with no file', () => {
    expect(contextNames()).toEqual(['local'])
    expect(currentName()).toBe('local')
  })

  it('takes $MIRAGE_CONTEXT over the file, and refuses an unknown one', () => {
    writeContext('dev', { url: 'https://dev.example', team: null })
    vi.stubEnv('MIRAGE_CONTEXT', 'dev')
    expect(currentName()).toBe('dev')
    vi.stubEnv('MIRAGE_CONTEXT', 'nope')
    expect(() => currentName()).toThrow(/no context 'nope'/)
  })

  it('keeps each context in its own file, readable by its owner', () => {
    writeContext('dev', { url: 'https://dev.example', team: null })
    writeCurrent('dev')
    expect(statSync(join(dir, 'contexts', 'dev.json')).mode & 0o777).toBe(0o600)
    expect(statSync(join(dir, 'current_context')).mode & 0o777).toBe(0o600)
    expect(readContext('dev')).toEqual({ url: 'https://dev.example', team: null })
  })

  it('refuses a context file of an unknown shape', () => {
    mkdirSync(join(dir, 'contexts'))
    for (const text of ['{"url": "", "extra": 1}', '["https://dev.example"]', '{not json']) {
      writeFileSync(join(dir, 'contexts', 'dev.json'), text)
      expect(() => readContext('dev')).toThrow(/malformed/)
    }
  })

  it('refuses a name that is no safe file name', () => {
    expect(checkName('dev.example-1')).toBe('dev.example-1')
    expect(() => checkName('../up')).toThrow(ContextError)
    expect(() => checkName('Dev')).toThrow(ContextError)
  })

  it('follows the daemon port for local, after its own URL and config.toml', () => {
    expect(localUrl({})).toBe('http://127.0.0.1:8765')
    expect(localUrl({ port: '9100' })).toBe('http://127.0.0.1:9100')
    vi.stubEnv('MIRAGE_DAEMON_PORT', '9200')
    expect(localUrl({ port: '9100' })).toBe('http://127.0.0.1:9200')
    expect(localUrl({ url: 'http://127.0.0.1:9300' })).toBe('http://127.0.0.1:9300')
    writeContext('local', { url: 'http://127.0.0.1:9400', team: null })
    expect(localUrl({ url: 'http://127.0.0.1:9300' })).toBe('http://127.0.0.1:9400')
  })

  it("sends a remote context's login there, and never config.toml's token", () => {
    writeFileSync(join(dir, 'config.toml'), '[daemon]\nauth_token = "local-only"\n')
    writeContext('dev', { url: 'https://dev.example', team: 'acme' })
    writeCurrent('dev')
    expect(loadDaemonSettings().authToken).toBe('')
    writeLogin(stored('https://dev.example'), loginPath('dev'))
    const settings = loadDaemonSettings()
    expect(settings).toMatchObject({ context: 'dev', url: 'https://dev.example', authToken: '' })
    expect(settings.login?.access_token).toBe('from-login')
  })

  it('keeps two contexts written one after another apart', () => {
    for (const name of ['a', 'b']) {
      writeContext(name, { url: `https://${name}.example`, team: null })
    }
    expect(contextNames()).toEqual(['a', 'b', 'local'])
  })

  it('picks the workspace from -w, then $MIRAGE_WORKSPACE', () => {
    vi.stubEnv('MIRAGE_WORKSPACE', 'env')
    expect(resolveWorkspace(undefined)).toBe('env')
    expect(resolveWorkspace('flag')).toBe('flag')
  })

  it('fails with a hint when no workspace is selected', async () => {
    const done = await runProgram(['shell', '-c', 'true'])
    expect(done.exitCode).toBe(2)
    expect(done.stderr).toContain('pass -w or set MIRAGE_WORKSPACE')
  })

  it('switches, runs one command elsewhere, and forgets a context', async () => {
    writeContext('dev', { url: 'https://dev.example', team: 'acme' })
    writeLogin(stored('https://dev.example'), loginPath('dev'))
    const once = await runProgram(['--context', 'dev', 'whoami'])
    expect(JSON.parse(once.stdout)).toMatchObject({
      context: 'dev',
      url: 'https://dev.example',
      team: 'acme',
    })
    expect(readCurrent()).toBe('local')
    expect((await runProgram(['context', 'use', 'dev'])).exitCode).toBe(0)
    expect(readCurrent()).toBe('dev')
    expect((await runProgram(['context', 'use', 'nope'])).exitCode).toBe(2)
    expect((await runProgram(['context', 'use', 'constructor'])).exitCode).toBe(2)
    expect((await runProgram(['context', 'delete', 'local'])).exitCode).toBe(2)
    expect((await runProgram(['context', 'delete', 'dev'])).exitCode).toBe(0)
    expect(readCurrent()).toBe('local')
    expect(existsSync(join(dir, 'logins', 'dev.json'))).toBe(false)
    expect(existsSync(join(dir, 'contexts', 'dev.json'))).toBe(false)
  })

  it('refuses to delete a context it does not have', async () => {
    const done = await runProgram(['context', 'delete', 'nope'])
    expect(done.exitCode).toBe(2)
    expect(done.stderr).toContain("no context 'nope'; run `mirage context list`")
  })

  it('prints the contexts and each change as a person reads them', async () => {
    writeContext('dev', { url: 'https://dev.example', team: 'acme' })
    const tty = process.stdout.isTTY
    process.stdout.isTTY = true
    try {
      expect((await runProgram(['context', 'use', 'dev'])).stdout).toBe('Using context dev.\n')
      expect((await runProgram(['context', 'list'])).stdout).toMatch(
        /\n\*\s+dev\s+https:\/\/dev\.example\s+acme\n/,
      )
      expect((await runProgram(['whoami'])).stdout).toBe(
        'context: dev\nurl: https://dev.example\nteam: acme\nuser: -\nrenew_by: -\n',
      )
      expect((await runProgram(['context', 'delete', 'dev'])).stdout).toBe('Deleted context dev.\n')
    } finally {
      process.stdout.isTTY = tty
    }
  })

  it('refuses a name that is no safe file name everywhere', async () => {
    writeContext('local', { url: '', team: 'acme' })
    for (const args of [
      ['context', 'delete', './local'],
      ['context', 'use', '../up'],
      ['--context', '../up', 'whoami'],
    ]) {
      expect((await runProgram(args)).exitCode).toBe(2)
    }
    expect(existsSync(join(dir, 'contexts', 'local.json'))).toBe(true)
  })

  it('lists the contexts when the current one is gone', async () => {
    writeFileSync(join(dir, 'current_context'), 'gone\n')
    const done = await runProgram(['context', 'list'])
    expect(done.exitCode).toBe(0)
    expect((JSON.parse(done.stdout) as { name: string }[]).map((r) => r.name)).toEqual(['local'])
  })

  it('keeps the daemon settings under daemon config', async () => {
    const done = await runProgram(['daemon', 'config', 'set', 'port', '9100'])
    expect(done.exitCode).toBe(0)
    expect(readFileSync(join(dir, 'config.toml'), 'utf-8')).toContain('port = 9100')
    expect(loadDaemonSettings().url).toBe('http://127.0.0.1:9100')
  })
})

/**
 * A server's `/v1/me` for a person in two teams, their own and acme: the
 * team header names the team a call acts in, refused for one they are not
 * in, while the token `key` acts as an API key and keeps its own team
 * whatever the header says. `me` false answers as a server without teams.
 */
class FakeTeams {
  url = ''
  me = true
  readonly asked: (string | undefined)[] = []
  readonly teams: Record<string, unknown>[] = [
    { id: 'team_own', kind: 'personal', name: 'Personal', slug: 'personal', role: 'owner' },
    { id: 'team_acme', kind: 'org', name: 'acme', slug: 'acme-1', role: 'admin' },
  ]
  private server: Server | undefined

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      const reply = (status: number, body: unknown): void => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      const auth = req.headers.authorization ?? ''
      const path = new URL(req.url ?? '/', this.url).pathname
      if (path === '/v1/workspaces') {
        reply(['Bearer person', 'Bearer key'].includes(auth) ? 200 : 401, { items: [] })
        return
      }
      if (path !== '/v1/me' || !this.me) {
        reply(404, { detail: 'Not Found' })
        return
      }
      const header = req.headers['x-strukto-team']
      const team = typeof header === 'string' ? header : undefined
      this.asked.push(team)
      if (auth === 'Bearer key') {
        reply(200, { team_id: 'team_own', via: 'api_key', teams: this.teams })
        return
      }
      if (team !== undefined && !this.teams.some((t) => t.id === team)) {
        reply(403, { detail: 'not a member of that team' })
        return
      }
      reply(200, { team_id: team ?? 'team_own', via: 'oauth', teams: [...this.teams, 'junk'] })
    })
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve))
    this.url = `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`
    return this
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections()
    await new Promise((resolve) => this.server?.close(resolve))
  }
}

describe('teams', () => {
  let dir: string
  let fake: FakeTeams
  let env: Record<string, string | undefined>

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mirage-teams-'))
    fake = await new FakeTeams().start()
    env = {
      MIRAGE_HOME: dir,
      MIRAGE_CONTEXT: undefined,
      MIRAGE_DAEMON_URL: undefined,
      MIRAGE_TOKEN: undefined,
    }
  })

  afterEach(async () => {
    await fake.stop()
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  const login = (...args: string[]) =>
    runCli(['login', fake.url, '--token', 'person', '--name', 'hosted', ...args], env)
  const team = () => readContext('hosted', { MIRAGE_HOME: dir })?.team

  it('logs in to the team named by its slug, name or ID', async () => {
    for (const [named, id] of [
      ['acme-1', 'team_acme'],
      ['Personal', 'team_own'],
      ['team_acme', 'team_acme'],
    ]) {
      const done = await login('--team', named ?? '')
      expect(done.code, named).toBe(0)
      expect(team(), named).toBe(id)
    }
    expect(fake.asked).toEqual([undefined, 'team_acme', undefined, undefined, 'team_acme'])
  })

  it('refuses a team the login is not in, and keeps nothing', async () => {
    const done = await login('--team', 'nope')
    expect(done.code).toBe(2)
    expect(done.stderr).toBe(`no team 'nope' at ${fake.url}; its teams: personal, acme-1\n`)
    expect(readContext('hosted', { MIRAGE_HOME: dir })).toBeNull()
    expect(existsSync(join(dir, 'logins', 'hosted.json'))).toBe(false)
  })

  it('refuses a name two teams share', async () => {
    fake.teams.push({ id: 'team_acme2', kind: 'org', name: 'acme', slug: 'acme-2', role: 'member' })
    const done = await login('--team', 'acme')
    expect(done.code).toBe(2)
    expect(done.stderr).toBe("'acme' names 2 teams; give one of acme-1, acme-2\n")
  })

  it('says an API key keeps its own team', async () => {
    const done = await runCli(
      ['login', fake.url, '--token', 'key', '--name', 'hosted', '--team', 'acme'],
      env,
    )
    expect(done.code).toBe(2)
    expect(done.stderr).toBe(
      `${fake.url} will not act in team 'acme' for this login: an API key, or a token that ` +
        'names its own organization, keeps its own team\n',
    )
  })

  it("keeps the context's team on a new login while the login still acts in it", async () => {
    expect((await login('--team', 'acme')).code).toBe(0)
    expect((await login()).code).toBe(0)
    expect(team()).toBe('team_acme')
    const key = await runCli(['login', fake.url, '--token', 'key', '--name', 'hosted'], env)
    expect(key.code).toBe(0)
    expect(team()).toBe('team_own')
    writeContext('hosted', { url: fake.url, team: 'team_gone' }, { MIRAGE_HOME: dir })
    expect((await login()).code).toBe(0)
    expect(team()).toBe('team_own')
    expect((await login()).code).toBe(0)
    expect(team()).toBe('team_own')
    expect(fake.asked.filter((t) => t === 'team_gone')).toEqual([])
  })

  it('wants a login and a server that names teams for --team', async () => {
    const browser = await runCli(['login', fake.url, '--team', 'acme'], env)
    expect(browser.code).toBe(2)
    expect(browser.stderr).toBe(`${fake.url} publishes no login to act in a team with\n`)
    fake.me = false
    const none = await login('--team', 'acme')
    expect(none.code).toBe(2)
    expect(none.stderr).toBe(`${fake.url} names no teams to act in\n`)
  })

  it("lists the login's teams and switches the context to one", async () => {
    expect((await login()).code).toBe(0)
    const listed = await runCli(['context', 'team'], env)
    expect(listed.code).toBe(0)
    expect(JSON.parse(listed.stdout)).toEqual([
      {
        id: 'team_own',
        name: 'Personal',
        slug: 'personal',
        kind: 'personal',
        role: 'owner',
        current: true,
      },
      { id: 'team_acme', name: 'acme', slug: 'acme-1', kind: 'org', role: 'admin', current: false },
    ])
    const tty = process.stderr.isTTY
    process.stderr.isTTY = true
    try {
      const switched = await runCli(['context', 'team', 'acme-1'], env, { tty: true })
      expect(switched.code).toBe(0)
      expect(switched.stdout).toBe('Using team acme-1 in context hosted.\n')
      expect(switched.stderr).toBe('hosted · team team_acme · team set\n')
    } finally {
      process.stderr.isTTY = tty
    }
    expect(team()).toBe('team_acme')
    const json = await runCli(['context', 'team', 'Personal'], env)
    expect(JSON.parse(json.stdout)).toEqual({ context: 'hosted', team: 'team_own' })
    writeContext('hosted', { url: fake.url, team: null }, { MIRAGE_HOME: dir })
    const table = await runCli(['context', 'team'], env, { tty: true })
    expect(table.stdout).toBe(
      [
        '   NAME      SLUG      KIND      ROLE   ID',
        '*  Personal  personal  personal  owner  team_own',
        '   acme      acme-1    org       admin  team_acme',
        '',
      ].join('\n'),
    )
  })

  it('says a context without a login, or a server without teams, has none to act in', async () => {
    const local = await runCli(['context', 'team'], env)
    expect(local.code).toBe(2)
    expect(local.stderr).toBe('context local has no login to act in a team with\n')
    writeContext('dev', { url: 'https://dev.example', team: null }, { MIRAGE_HOME: dir })
    const remote = await runCli(['--context', 'dev', 'context', 'team', 'acme'], env)
    expect(remote.code).toBe(2)
    expect(remote.stderr).toBe(
      'context dev has no login to act in a team with; run `mirage login https://dev.example --name dev`\n',
    )
    expect((await login()).code).toBe(0)
    fake.me = false
    const none = await runCli(['context', 'team'], env)
    expect(none.code).toBe(2)
    expect(none.stderr).toBe(`${fake.url} names no teams to act in\n`)
  })

  it('reads only the teams a /v1/me answer lists', () => {
    expect(teamsOf(null)).toEqual([])
    expect(teamsOf({ teams: 'none' })).toEqual([])
    expect(teamsOf({ teams: [null, { id: 1 }, { id: 'team_x', name: 7 }] })).toEqual([
      { id: 'team_x', name: '', slug: '', kind: '', role: '' },
    ])
    expect(() =>
      pickTeam([{ id: 'team_x', name: '', slug: '', kind: '', role: '' }], 'y', 'u'),
    ).toThrow("no team 'y' at u; its teams: team_x")
  })
})
