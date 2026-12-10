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
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runCli } from '../tests/fixtures/run_cli.ts'
import { type Access, type Member, accessLabel } from './access.ts'
import { writeContext, writeCurrent, writeLogin } from './credentials.ts'

const OWNER = 'usr_owner'
const MEMBER = 'usr_member'

interface Seen {
  method: string
  path: string
  team: string | undefined
  auth: string | undefined
  body: unknown
}

/**
 * The hosted API's access routes for one team's terminals, as its fake:
 * `routes` false answers as a Mirage server does, which has none (a local
 * daemon), `refusal` refuses every change with that reason, and `broken`
 * fails every change. `listing` answers the access list with that status
 * and `creator` the terminal's lookup.
 */
class FakeHosted {
  url = ''
  readonly seen: Seen[] = []
  readonly terminals = new Set(['company'])
  routes = true
  refusal: string | null = null
  broken = false
  listing = 200
  creator: [number, unknown] = [200, { id: 'company', created_by: OWNER }]
  readonly access: Access = {
    profiles: ['member', 'designer'],
    default_profile: null,
    can_manage: true,
    items: [
      {
        user_id: OWNER,
        email: 'owner@example.com',
        name: 'Owner',
        role: 'owner',
        full: false,
        profile: null,
        given: false,
      },
      {
        user_id: MEMBER,
        email: 'Member@Example.com',
        name: null,
        role: 'member',
        full: false,
        profile: 'member',
        given: true,
      },
    ],
  }
  private server: Server | undefined

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk: Buffer) => (raw += chunk.toString()))
      req.on('end', () => {
        const path = new URL(req.url ?? '/', 'http://fake').pathname
        const team = req.headers['x-strukto-team']
        this.seen.push({
          method: req.method ?? '',
          path,
          team: typeof team === 'string' ? team : undefined,
          auth: req.headers.authorization,
          body: raw === '' ? undefined : JSON.parse(raw),
        })
        const [status, body] = this.answer(req.method ?? '', path, raw)
        if (body === undefined) {
          res.writeHead(status).end()
          return
        }
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(body))
      })
    })
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve))
    this.url = `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`
    return this
  }

  private answer(method: string, path: string, raw: string): [number, unknown] {
    if (path === '/v1/health') return [200, { status: 'ok' }]
    const parts = /^\/v1\/workspaces\/([^/]+)(\/access(?:\/([^/]+))?)?$/.exec(path)
    if (parts === null) return [404, { error: { code: 'not_found', message: 'not found' } }]
    const [, ref = '', access, user] = parts
    if (access !== undefined && !this.routes) {
      return [404, { error: { code: 'not_found', message: 'not found' } }]
    }
    if (!this.terminals.has(ref)) {
      const missing = 'workspace not found'
      return [
        404,
        this.routes ? { detail: missing } : { error: { code: 'not_found', message: missing } },
      ]
    }
    if (access === undefined) return this.creator
    if (user === undefined) {
      return this.listing === 200 ? [200, this.access] : [this.listing, { detail: 'no' }]
    }
    if (this.refusal !== null) return [403, { detail: this.refusal }]
    if (this.broken) return [500, { detail: 'boom' }]
    const member = this.access.items.find((m) => m.user_id === user)
    if (member === undefined) return [404, { detail: 'member not found' }]
    if (method === 'DELETE') {
      Object.assign(member, { full: false, profile: null, given: false })
      return [204, undefined]
    }
    const profile = (JSON.parse(raw) as { profile?: string }).profile ?? null
    Object.assign(member, { full: profile === null, profile, given: true })
    return [200, { user_id: user, full: profile === null, profile }]
  }

  /** The changes the fake was asked for, as method and path. */
  changes(): string[] {
    return this.seen
      .filter((s) => s.method === 'PUT' || s.method === 'DELETE')
      .map((s) => `${s.method} ${s.path}`)
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections()
    await new Promise((resolve) => this.server?.close(resolve))
  }
}

function member(fields: Partial<Member>): Member {
  return {
    user_id: 'usr_x',
    email: 'x@example.com',
    name: null,
    role: 'member',
    full: false,
    profile: null,
    given: false,
    ...fields,
  }
}

describe('accessLabel', () => {
  const access = (fields: Partial<Access> = {}): Access => ({
    profiles: ['member'],
    default_profile: null,
    can_manage: true,
    items: [],
    ...fields,
  })

  it('names what each member runs as', () => {
    expect(accessLabel(member({ full: true, given: true }), access(), null)).toBe('admin')
    expect(accessLabel(member({ profile: 'member', given: true }), access(), null)).toBe('member')
    expect(accessLabel(member({}), access(), null)).toBe('none')
    expect(accessLabel(member({ user_id: OWNER }), access(), OWNER)).toBe('admin')
    expect(accessLabel(member({}), access({ default_profile: 'member' }), OWNER)).toBe(
      'member (default)',
    )
  })

  it('makes every member an admin in a terminal without profiles', () => {
    expect(
      accessLabel(member({ profile: 'gone', given: true }), access({ profiles: [] }), null),
    ).toBe('admin')
  })
})

describe('mirage access', () => {
  let home: string
  let fake: FakeHosted
  let env: Record<string, string | undefined>

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'mirage-access-'))
    fake = await new FakeHosted().start()
    env = {
      MIRAGE_HOME: home,
      MIRAGE_CONTEXT: undefined,
      MIRAGE_DAEMON_URL: fake.url,
      MIRAGE_TOKEN: 'key',
    }
  })

  afterEach(async () => {
    await fake.stop()
    rmSync(home, { recursive: true, force: true })
  })

  it('lists each member with what they run as', async () => {
    const done = await runCli(['access', 'list', 'company'], env, { tty: true })
    expect(done.code).toBe(0)
    expect(done.stdout).toBe(
      [
        'MEMBER              NAME   ROLE    ACCESS',
        'owner@example.com   Owner  owner   admin',
        'Member@Example.com         member  member',
        '',
        'profiles: member, designer',
        'default: none',
        '',
      ].join('\n'),
    )
    const json = await runCli(['access', 'list', 'company'], env)
    expect(JSON.parse(json.stdout)).toEqual(fake.access)
  })

  it('shows a terminal without profiles as admin for all', async () => {
    fake.access.profiles = []
    const done = await runCli(['access', 'list', 'company'], env, { tty: true })
    expect(done.stdout).toContain('Member@Example.com         member  admin\n')
    expect(done.stdout).toContain('profiles: -\n')
  })

  it('gives a member found by email a profile, and admin access by user ID', async () => {
    const tty = process.stderr.isTTY
    process.stderr.isTTY = true
    try {
      const profile = await runCli(
        ['access', 'set', 'company', 'member@example.com', '--profile', 'designer'],
        env,
        { tty: true },
      )
      expect(profile.code).toBe(0)
      expect(profile.stdout).toBe('member@example.com runs as designer in company.\n')
      expect(profile.stderr).toBe('local · access set in company\n')
    } finally {
      process.stderr.isTTY = tty
    }
    const admin = await runCli(['access', 'set', 'company', MEMBER, '--admin'], env)
    expect(JSON.parse(admin.stdout)).toEqual({ user_id: MEMBER, full: true, profile: null })
    const human = await runCli(['access', 'set', 'company', MEMBER, '--admin'], env, { tty: true })
    expect(human.stdout).toBe(`${MEMBER} has admin access to company.\n`)
    expect(fake.seen.filter((s) => s.method === 'PUT').map((s) => s.body)).toEqual([
      { profile: 'designer' },
      { full: true },
      { full: true },
    ])
    expect(fake.changes()).toContain(`PUT /v1/workspaces/company/access/${MEMBER}`)
  })

  it('takes back what a member was given', async () => {
    const done = await runCli(['access', 'rm', 'company', MEMBER], env, { tty: true })
    expect(done.code).toBe(0)
    expect(done.stdout).toBe(`${MEMBER} has no access to company now.\n`)
    expect(fake.changes()).toEqual([`DELETE /v1/workspaces/company/access/${MEMBER}`])
    const json = await runCli(['access', 'rm', 'company', MEMBER], env)
    expect(JSON.parse(json.stdout)).toEqual({ user_id: MEMBER })
  })

  it('says what a member runs as once their own access is gone', async () => {
    fake.access.default_profile = 'member'
    const fallback = await runCli(['access', 'rm', 'company', MEMBER], env, { tty: true })
    expect(fallback.stdout).toBe(`${MEMBER} runs as member (default) in company now.\n`)
    fake.access.default_profile = null
    const creator = await runCli(['access', 'rm', 'company', 'owner@example.com'], env, {
      tty: true,
    })
    expect(creator.stdout).toBe('owner@example.com has admin access to company now.\n')
  })

  it('wants a profile or admin access, not both or neither', async () => {
    for (const extra of [[], ['--profile', 'member', '--admin']]) {
      const done = await runCli(['access', 'set', 'company', MEMBER, ...extra], env)
      expect(done.code).toBe(2)
      expect(done.stderr).toBe('give --profile NAME or --admin\n')
    }
    expect(fake.seen).toEqual([])
  })

  it('refuses a member the team does not have before any change', async () => {
    for (const verb of [
      ['set', 'company', 'nobody@example.com', '--admin'],
      ['rm', 'company', 'usr_nobody'],
    ]) {
      const done = await runCli(['access', ...verb], env)
      expect(done.code).toBe(2)
      expect(done.stderr).toContain("in company's team; run `mirage access list company`")
    }
    expect(fake.changes()).toEqual([])
  })

  it('refuses a profile the terminal does not have before any change', async () => {
    const done = await runCli(['access', 'set', 'company', MEMBER, '--profile', 'nope'], env)
    expect(done.code).toBe(2)
    expect(done.stderr).toBe("company has no profile 'nope'; its profiles: member, designer\n")
    fake.access.profiles = []
    const none = await runCli(['access', 'set', 'company', MEMBER, '--profile', 'nope'], env)
    expect(none.stderr).toBe("company has no profile 'nope'; its profiles: none\n")
    expect(fake.changes()).toEqual([])
  })

  it('prints the answer of a change that fails', async () => {
    fake.broken = true
    for (const verb of [
      ['set', 'company', MEMBER, '--admin'],
      ['rm', 'company', MEMBER],
    ]) {
      const done = await runCli(['access', ...verb], env)
      expect(done.code).toBe(2)
      expect(done.stderr).toBe('error 500: {"detail":"boom"}\n')
    }
  })

  it('says who changes access when the server refuses', async () => {
    fake.refusal = 'an API key cannot change who reaches what in a terminal; sign in to'
    for (const verb of [
      ['set', 'company', MEMBER, '--admin'],
      ['rm', 'company', MEMBER],
    ]) {
      const done = await runCli(['access', ...verb], env)
      expect(done.code).toBe(2)
      expect(done.stderr).toBe(
        `error 403: ${JSON.stringify({ detail: fake.refusal })}\n` +
          "only company's creator and the team's owners and admins change its access, " +
          'logged in with `mirage login`; an API key cannot\n',
      )
    }
  })

  it('says who manages access, or prints the answer, when the list is refused', async () => {
    fake.listing = 403
    const refused = await runCli(['access', 'list', 'company'], env)
    expect(refused.code).toBe(2)
    expect(refused.stderr).toContain("only company's creator and the team's owners and admins")
    fake.listing = 500
    const failed = await runCli(['access', 'list', 'company'], env)
    expect(failed.code).toBe(2)
    expect(failed.stderr).toBe('error 500: {"detail":"no"}\n')
  })

  it("lists the access without a creator when the terminal's lookup names none", async () => {
    for (const creator of [
      [500, { detail: 'busy' }],
      [200, { id: 'company' }],
    ] as [number, unknown][]) {
      fake.creator = creator
      const done = await runCli(['access', 'list', 'company'], env, { tty: true })
      expect(done.code).toBe(0)
      expect(done.stdout).toContain('owner@example.com   Owner  owner   none\n')
    }
  })

  it('says a server without per-member access has none', async () => {
    fake.routes = false
    const done = await runCli(['access', 'list', 'company'], env)
    expect(done.code).toBe(2)
    expect(done.stderr).toBe(`${fake.url} has no per-member access\n`)
  })

  it('names a terminal the team does not have', async () => {
    const hosted = await runCli(['access', 'list', 'nope'], env)
    expect(hosted.code).toBe(2)
    expect(hosted.stderr).toBe('error 404: {"detail":"workspace not found"}\n')
    fake.routes = false
    const daemon = await runCli(['access', 'rm', 'nope', MEMBER], env)
    expect(daemon.code).toBe(2)
    expect(daemon.stderr).toBe('error 404: workspace not found\n')
  })

  it("acts in the context's team with its login, and in no team with a token", async () => {
    writeContext('hosted', { url: fake.url, team: 'team_org' }, { MIRAGE_HOME: home })
    writeCurrent('hosted', { MIRAGE_HOME: home })
    writeLogin(
      {
        url: fake.url,
        access_token: 'from-login',
        logged_in_at: Date.now() / 1000,
        refresh_token: null,
        expires_at: null,
        client_id: null,
        token_endpoint: null,
      },
      join(home, 'logins', 'hosted.json'),
    )
    const viaLogin = await runCli(['access', 'list', 'company'], {
      ...env,
      MIRAGE_TOKEN: undefined,
      MIRAGE_DAEMON_URL: undefined,
    })
    expect(viaLogin.code).toBe(0)
    const asked = fake.seen.filter((s) => s.path.startsWith('/v1/workspaces/'))
    expect(asked.map((s) => [s.team, s.auth])).toEqual([
      ['team_org', 'Bearer from-login'],
      ['team_org', 'Bearer from-login'],
    ])
    fake.seen.length = 0
    await runCli(['access', 'list', 'company'], { ...env, MIRAGE_DAEMON_URL: undefined })
    expect(fake.seen.map((s) => [s.team, s.auth])).toContainEqual([undefined, 'Bearer key'])
    expect(fake.seen.every((s) => s.team === undefined)).toBe(true)
  })
})
