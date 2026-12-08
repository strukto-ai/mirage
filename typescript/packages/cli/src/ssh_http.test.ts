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
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex, PassThrough } from 'node:stream'
import type * as Server from '@struktoai/mirage-server'
import type { MirageApp } from '@struktoai/mirage-server'
import ssh2, { type ClientChannel } from 'ssh2'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { DaemonClient } from './client.ts'
import { carriesNoSsh, serveSshOverHttp, servesOverHttp } from './ssh_http.ts'

const RAM = { config: { mounts: { '/': { vfs: 'ram', mode: 'WRITE' } } } }
const HOST_KEY = ssh2.utils.generateKeyPairSync('ed25519').private
const dirs: string[] = []
const apps: MirageApp[] = []
const clients: ssh2.Client[] = []
let server: typeof Server

beforeAll(async () => {
  server = await import('@struktoai/mirage-server')
}, 60_000)

afterEach(async () => {
  for (const c of clients.splice(0)) c.end()
  for (const app of apps.splice(0)) await app.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A Mirage server, with workspace `w`, answering on a port of its own. */
async function serving(): Promise<{ app: MirageApp; url: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'mirage-ssh-http-'))
  dirs.push(dir)
  const app = server.buildApp({
    authConfig: { mode: 'local' },
    stateRoot: join(dir, 'state'),
    sshConfig: {
      port: null,
      host: '127.0.0.1',
      hostKeyFile: join(dir, 'host_key'),
      authorizedKeysFile: join(dir, 'authorized_keys'),
    },
  })
  apps.push(app)
  await app.listen({ host: '127.0.0.1', port: 0 })
  await app.inject({ method: 'POST', url: '/v1/workspaces', payload: { ...RAM, id: 'w' } })
  const port = (app.server.address() as AddressInfo).port
  return { app, url: `http://127.0.0.1:${String(port)}` }
}

/** Two ends of one connection. */
function pair(): [Duplex, Duplex] {
  const there = new PassThrough()
  const back = new PassThrough()
  return [
    Duplex.from({ readable: back, writable: there }),
    Duplex.from({ readable: there, writable: back }),
  ]
}

/** An SSH client logged in to `workspace`, served here over `url`'s API. */
async function connect(url: string, workspace = 'w'): Promise<ssh2.Client> {
  const [mine, theirs] = pair()
  const client = new DaemonClient({ context: 'default', url, authToken: '', idleGraceSeconds: 0 })
  void serveSshOverHttp({ client, workspace, socket: theirs, hostKey: HOST_KEY })
  const ssh = new ssh2.Client()
  clients.push(ssh)
  await new Promise<void>((resolve, reject) => {
    ssh.on('ready', resolve).on('error', reject)
    ssh.connect({ sock: mine, username: workspace, hostVerifier: () => true })
  })
  return ssh
}

interface Ran {
  out: string
  err: string
  code: number | null
}

/** What a channel printed, and its exit status, once it closes. */
function drained(stream: ClientChannel): Promise<Ran> {
  return new Promise((resolve) => {
    let out = ''
    let err = ''
    let code: number | null = null
    stream.on('data', (d: Buffer) => (out += d.toString()))
    stream.stderr.on('data', (d: Buffer) => (err += d.toString()))
    stream.on('exit', (c: number | null) => (code = c))
    stream.on('close', () => {
      resolve({ out, err, code })
    })
  })
}

function exec(ssh: ssh2.Client, command: string, input = ''): Promise<Ran> {
  return new Promise((resolve, reject) => {
    ssh.exec(command, (error, stream) => {
      if (error !== undefined) {
        reject(error)
        return
      }
      resolve(drained(stream))
      stream.end(input)
    })
  })
}

function shell(ssh: ssh2.Client, script: string, tty = false): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const opened = (error: Error | undefined, stream: ClientChannel): void => {
      if (error !== undefined) {
        reject(error)
        return
      }
      resolve(drained(stream))
      stream.end(script)
    }
    if (tty) ssh.shell({ term: 'xterm' }, opened)
    else ssh.shell(false, opened)
  })
}

const sessions = async (app: MirageApp): Promise<string[]> =>
  (await app.inject({ method: 'GET', url: '/v1/workspaces/w/sessions' }))
    .json<{
      items: { session_id: string }[]
    }>()
    .items.map((s) => s.session_id)

describe('ssh over the HTTP API', () => {
  it('runs a command in a session of its own, closed when it ends', async () => {
    const { app, url } = await serving()
    const before = await sessions(app)
    const ssh = await connect(url)
    expect(await exec(ssh, 'mkdir /d && cd /d && pwd')).toEqual({ out: '/d\n', err: '', code: 0 })
    // A fresh session per channel, as sshd gives each a process: no cd carries over.
    expect((await exec(ssh, 'pwd')).out).toBe('/\n')
    expect(await sessions(app)).toEqual(before)
  })

  it("gives a command the channel's input, and answers its exit status", async () => {
    const { url } = await serving()
    const ssh = await connect(url)
    expect(await exec(ssh, 'cat > /f && wc -l < /f', 'one\ntwo\n')).toMatchObject({
      out: '2\n',
      code: 0,
    })
    expect((await exec(ssh, 'cat /f')).out).toBe('one\ntwo\n')
    expect(await exec(ssh, 'echo oops >&2; exit 3')).toEqual({ out: '', err: 'oops\n', code: 3 })
  })

  it('reads a shell without a terminal line by line, to exit', async () => {
    const { url } = await serving()
    const ssh = await connect(url)
    const ran = await shell(ssh, 'mkdir /s\ncd /s\npwd\necho $((1 + 2))\nexit 4\necho never\n')
    expect(ran).toEqual({ out: '/s\n3\n', err: '', code: 4 })
  })

  it('prompts on a terminal with its working directory, and logs out at end of input', async () => {
    const { url } = await serving()
    const ssh = await connect(url)
    const ran = await shell(ssh, 'mkdir /t\rcd /t\recho hi\r', true)
    expect(ran.out).toContain('mirage:/$ ')
    expect(ran.out).toContain('mirage:/t$ ')
    expect(ran.out).toContain('hi\r\n')
    expect(ran.out.endsWith('logout\r\n')).toBe(true)
    expect(ran.code).toBe(0)
  })

  it('says why a workspace it cannot reach refused, and refuses sftp', async () => {
    const { url } = await serving()
    const ssh = await connect(url, 'nowhere')
    const ran = await exec(ssh, 'pwd')
    expect(ran.code).toBe(1)
    expect(ran.err).toMatch(/^mirage: error 404: workspace not found/)
    const sftp = await new Promise<Error | undefined>((resolve) => {
      ssh.sftp((error) => {
        resolve(error)
      })
    })
    expect(sftp).toBeInstanceOf(Error)
  })

  it('takes a 404 or 501 from /ssh as a server carrying no SSH', () => {
    expect([404, 501].map(carriesNoSsh)).toEqual([true, true])
    expect([null, 401, 403, 500, 502].map(carriesNoSsh)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ])
  })

  it('serves SSH here only for a workspace the server has, which a 404 alone does not say', async () => {
    const { url } = await serving()
    const client = new DaemonClient({ context: 'default', url, authToken: '', idleGraceSeconds: 0 })
    expect(await servesOverHttp(client, 'w', 404)).toBe(true)
    expect(await servesOverHttp(client, 'w', 501)).toBe(true)
    expect(await servesOverHttp(client, 'missing', 404)).toBe(false)
    expect(await servesOverHttp(client, 'w', 401)).toBe(false)
  })
})
