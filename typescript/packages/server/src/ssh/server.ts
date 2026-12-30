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

import { access, readFile } from 'node:fs/promises'
import type { AddressInfo, Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import type * as Ssh2Mod from 'ssh2'
import type {
  AuthContext,
  Connection,
  ParsedKey,
  PseudoTtyInfo,
  ServerChannel,
  ServerConfig,
  SetEnvInfo,
} from 'ssh2'
import type { WorkspaceRegistry } from '../registry.ts'
import type { SSHConfig } from './config.ts'
import { serveCodex } from './codex.ts'
import {
  ACCOUNT_OPTION,
  CODEX_SUBSYSTEM,
  KEEPALIVE_COUNT_MAX,
  KEEPALIVE_INTERVAL_SECONDS,
  LOOPBACK_HOSTS,
  PROFILE_OPTION,
} from './constants.ts'
import { ENV_TRACE_CONTEXT } from '../env.ts'
import { SSHConfigError } from './errors.ts'
import { loadHostKey } from './keys.ts'
import { serveForward } from './forward.ts'
import { refuse } from './login.ts'
import { serveSFTP } from './sftp.ts'
import { handleChannel, type ShellChannel } from './shell.ts'
import type { ChannelRequest, Endpoint, SSHListener } from './types.ts'
import { getLogger } from '@struktoai/mirage-core/utils/log'

const logger = getLogger('mirage.server.ssh.server')

/**
 * ssh2 is CommonJS, and Node's ESM loader names only the exports it can
 * find statically (`Client`, not `Server` or `utils`); the whole module is
 * its default export.
 */
async function loadSsh2(): Promise<typeof Ssh2Mod> {
  let mod: typeof Ssh2Mod & { default?: typeof Ssh2Mod }
  try {
    mod = await import('ssh2')
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new SSHConfigError(
      `ssh_port is set but the SSH server needs ssh2; install it beside the daemon (npm install ssh2): ${message}`,
    )
  }
  return mod.default ?? mod
}

/** A key allowed to log in, with the profile and account its line binds it to. */
export interface AuthorizedKey {
  key: ParsedKey
  /** The line's `mirage-profile` values; empty when it has none. */
  profile: readonly string[]
  /** The line's `mirage-account` values; empty when it has none. */
  account: readonly string[]
}

/**
 * The public keys allowed to log in, read fresh for every attempt so a key
 * added or revoked takes effect on the next login. A line that cannot be
 * read is skipped with a warning. `mirage-profile` and `mirage-account`
 * are the OpenSSH-style key options this endpoint reads; a line carrying any
 * other (`command=`, `from=`, ...) is skipped too, since the endpoint does not
 * honor it and so will not accept the key as if it were absent.
 */
export async function readAuthorizedKeys(
  path: string,
  utils: typeof Ssh2Mod.utils,
): Promise<AuthorizedKey[]> {
  let text: string
  try {
    text = await readFile(path, 'utf-8')
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    logger.warn?.(`ssh: refusing logins, cannot read ${path}: ${message}`)
    return []
  }
  const keys: AuthorizedKey[] = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const parsed = authorizedKey(line, utils)
    if (parsed instanceof Error) {
      logger.warn?.(`ssh: skipping an authorized key that cannot be read: ${parsed.message}`)
      continue
    }
    keys.push(parsed)
  }
  return keys
}

/**
 * One authorized_keys line as its key and its `mirage-profile` and
 * `mirage-account` values. A line ssh2 reads as it stands carries no
 * options; otherwise its leading options field (comma-separated `name` or
 * `name="value"`, `\"` escaping a quote) is split off the way OpenSSH reads
 * it, and a line that does not start with one keeps ssh2's error.
 */
function authorizedKey(line: string, utils: typeof Ssh2Mod.utils): AuthorizedKey | Error {
  const plain = utils.parseKey(line)
  if (!(plain instanceof Error)) return { key: plain, profile: [], account: [] }
  const profile: string[] = []
  const account: string[] = []
  let unsupported: string | null = null
  let at = 0
  for (;;) {
    const name = /^[A-Za-z0-9-]+/.exec(line.slice(at))?.[0]
    if (name === undefined) return plain
    at += name.length
    let value = ''
    if (line[at] === '=') {
      if (line[at + 1] !== '"') return plain
      at += 2
      while (at < line.length && line[at] !== '"') {
        if (line[at] === '\\' && line[at + 1] === '"') at += 1
        value += line.charAt(at)
        at += 1
      }
      if (at >= line.length) return plain
      at += 1
    }
    const option = name.toLowerCase()
    if (option === PROFILE_OPTION) profile.push(value)
    else if (option === ACCOUNT_OPTION) account.push(value)
    else unsupported ??= name
    if (line[at] === ',') {
      at += 1
      continue
    }
    if (line[at] !== ' ' && line[at] !== '\t') return plain
    if (unsupported !== null) return new Error(`unsupported key option ${unsupported}`)
    const key = utils.parseKey(line.slice(at).trim())
    return key instanceof Error ? key : { key, profile, account }
  }
}

/**
 * Admit a public key in the authorized keys, matched by type and data, and
 * nothing else: no passwords, no keyboard-interactive. A key the client
 * only offers is accepted as usable; a signed attempt must verify.
 */
async function authenticate(
  ctx: AuthContext,
  keysFile: string,
  utils: typeof Ssh2Mod.utils,
): Promise<AuthorizedKey | null> {
  if (ctx.method !== 'publickey') {
    ctx.reject(['publickey'])
    return null
  }
  const { algo, data } = ctx.key
  const match = (await readAuthorizedKeys(keysFile, utils)).find(
    (k) => k.key.type === algo && k.key.getPublicSSH().equals(data),
  )
  if (match === undefined) {
    ctx.reject(['publickey'])
    return null
  }
  if (ctx.signature === undefined) return match
  const verified: unknown =
    ctx.blob !== undefined && match.key.verify(ctx.blob, ctx.signature, ctx.hashAlgo)
  if (verified === true) return match
  ctx.reject(['publickey'])
  return null
}

/** Decides a login: the profile and account it runs as, or null once refused. */
type Admit = (ctx: AuthContext) => Promise<Pick<AuthorizedKey, 'profile' | 'account'> | null>

/**
 * Admit a login the HTTPS route already authenticated: its token was checked
 * and its account allowed the workspace the URL names, so it needs no key,
 * may only name that workspace, and runs as that account.
 */
function admitTunnel(workspaceId: string, account: string | null): Admit {
  return (ctx) => {
    if (ctx.username !== workspaceId) {
      ctx.reject([])
      return Promise.resolve(null)
    }
    return Promise.resolve({ profile: [], account: account === null ? [] : [account] })
  }
}

function serveConnection(
  client: Connection,
  registry: WorkspaceRegistry,
  admit: Admit,
  peer: Endpoint,
  local: Endpoint,
): void {
  let username = ''
  let profile: readonly string[] = []
  let account: readonly string[] = []
  // ssh2 holds a channel's close until its input is read out, so a line
  // that reads none (a forward whose port has stopped reading) learns of
  // the drop from the connection's own close.
  const closed = new AbortController()
  const gone = closed.signal
  client.once('close', () => {
    closed.abort()
  })
  client.on('authentication', (ctx) => {
    void admit(ctx)
      .then((match) => {
        if (match !== null) {
          username = ctx.username
          profile = match.profile
          account = match.account
          ctx.accept()
        }
      })
      .catch((error: unknown) => {
        logger.warn?.('ssh: authentication failed', error)
        ctx.reject(['publickey'])
      })
  })
  client.on('ready', () => {
    // A forward to the loopback of the machine the login's lines run on
    // runs as a line of its own (`serveForward`); any other host is refused.
    client.on('tcpip', (accept, reject, info) => {
      if (!LOOPBACK_HOSTS.has(info.destIP)) {
        reject()
        return
      }
      void serveForward(registry, { username, profile, account }, info.destPort, accept(), gone)
    })
    client.on('session', (accept) => {
      const session = accept()
      let term: string | null = null
      let shell: ShellChannel | null = null
      const env: Record<string, string> = {}
      const start = (channel: ServerChannel, command: string | null): void => {
        const request: ChannelRequest = {
          username,
          profile,
          account,
          command,
          term,
          env,
          peer,
          local,
          gone,
        }
        void handleChannel(registry, channel, request, (s) => {
          shell = s
        })
      }
      // A request that asks no reply, as OpenSSH sends env, window-change
      // and signal, gets no accept or reject from ssh2: calling the missing
      // one would throw in ssh2's parser, which then drops the connection.
      session.on(
        'pty',
        (acceptPty: (() => void) | undefined, _reject: unknown, info: PseudoTtyInfo) => {
          term = (info as PseudoTtyInfo & { term?: string }).term ?? ''
          acceptPty?.()
        },
      )
      session.on(
        'env',
        (
          acceptEnv: (() => void) | undefined,
          rejectEnv: (() => void) | undefined,
          info: SetEnvInfo,
        ) => {
          if (!(ENV_TRACE_CONTEXT as readonly string[]).includes(info.key)) {
            rejectEnv?.()
            return
          }
          env[info.key] = info.val
          acceptEnv?.()
        },
      )
      session.on('window-change', (acceptResize: (() => void) | undefined) => {
        acceptResize?.()
      })
      session.on('signal', (acceptSignal: (() => void) | undefined) => {
        acceptSignal?.()
        shell?.signal()
      })
      session.on('shell', (acceptShell) => {
        start(acceptShell(), null)
      })
      session.on('exec', (acceptExec, _reject, info) => {
        start(acceptExec(), info.command)
      })
      session.on('sftp', (acceptSftp) => {
        serveSFTP(registry, username, profile, account, acceptSftp())
      })
      session.on('subsystem', (acceptSubsystem, _reject, info) => {
        const channel = acceptSubsystem()
        if (info.name !== CODEX_SUBSYSTEM) {
          refuse(channel, `unsupported subsystem: ${info.name}`)
          return
        }
        const request: ChannelRequest = {
          username,
          profile,
          account,
          command: null,
          term: null,
          env,
          peer,
          local,
          gone,
        }
        void serveCodex(registry, channel, request)
      })
    })
  })
  client.on('error', (err: NodeJS.ErrnoException) => {
    // A client that vanishes mid-handshake or mid-session resets the
    // socket; that ends its channels, and is not the daemon's failure.
    if (err.code !== 'ECONNRESET') logger.warn?.(`ssh: connection error: ${err.message}`)
  })
}

/** What every SSH connection the daemon serves runs with. */
async function serverOptions(
  config: SSHConfig,
  utils: typeof Ssh2Mod.utils,
): Promise<ServerConfig> {
  return {
    hostKeys: [await loadHostKey(config.hostKeyFile, utils)],
    keepaliveInterval: KEEPALIVE_INTERVAL_SECONDS * 1000,
    keepaliveCountMax: KEEPALIVE_COUNT_MAX,
  }
}

/**
 * Listen for SSH, serving the daemon's workspaces.
 *
 * `ssh <workspace-id>@host` opens a shell in that workspace, `ssh
 * <workspace-id>@host cmd` runs one line, `sftp`/`scp` reach its files,
 * and the `codex-exec` subsystem serves Codex's tools. Each channel runs
 * as a fresh mirage session under the workspace's default profile. ssh2 is loaded here, on first use, the way
 * the Python daemon loads asyncssh only once a port is set.
 */
export async function startSSHServer(
  registry: WorkspaceRegistry,
  config: SSHConfig,
): Promise<SSHListener> {
  const listenPort = config.port
  if (listenPort === null) throw new Error('the SSH endpoint needs ssh_port')
  const ssh2 = await loadSsh2()
  try {
    await access(config.authorizedKeysFile)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    logger.warn?.(
      `ssh: ${config.authorizedKeysFile} does not exist; every login will be refused until it holds a public key`,
    )
  }
  const clients = new Set<Connection>()
  let port = listenPort
  const server = new ssh2.Server(await serverOptions(config, ssh2.utils), (client, info) => {
    clients.add(client)
    client.on('close', () => {
      clients.delete(client)
    })
    const peer = { address: info.ip, port: info.port }
    const admit: Admit = (ctx) => authenticate(ctx, config.authorizedKeysFile, ssh2.utils)
    serveConnection(client, registry, admit, peer, { address: config.host, port })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(listenPort, config.host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  port = (server.address() as AddressInfo).port
  return {
    port,
    close: async () => {
      for (const client of clients) client.end()
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve()
        })
      })
    },
  }
}

/**
 * Serve one SSH connection the HTTPS route carries over `stream`. The route
 * has checked the caller's token and that its account may use
 * `workspaceId`, so the login needs no key: it may only name that
 * workspace, and runs as that account. Resolves once the connection ends.
 */
export async function serveTunnel(
  registry: WorkspaceRegistry,
  config: SSHConfig,
  stream: Duplex,
  workspaceId: string,
  account: string | null,
  peer: Endpoint,
  local: Endpoint,
): Promise<void> {
  const ssh2 = await loadSsh2()
  const ended = new Promise<void>((resolve) => {
    stream.once('close', resolve)
  })
  const server = new ssh2.Server(await serverOptions(config, ssh2.utils), (client) => {
    serveConnection(client, registry, admitTunnel(workspaceId, account), peer, local)
  })
  server.injectSocket(stream as Socket)
  await ended
}
