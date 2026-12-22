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

import { createHmac } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { resolve } from 'node:path'
import type * as Ssh2Mod from 'ssh2'
import type {
  AnyAuthMethod,
  BaseAgent,
  ConnectConfig,
  IdentityCallback,
  ParsedKey,
  SignCallback,
  ServerHostKeyAlgorithm,
  SigningRequestOptions,
} from 'ssh2'
import { getLogger } from '@struktoai/mirage-core/utils/log'

const logger = getLogger('mirage.utils.ssh')

const HOST_KEY_ALGORITHMS: ServerHostKeyAlgorithm[] = [
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'rsa-sha2-512',
  'rsa-sha2-256',
  'ssh-rsa',
  'ssh-dss',
]

/**
 * ssh2's whole export. It is CommonJS, and Node names only some of what it
 * exports (`Client`, `createAgent`, not `utils`); `default` holds all of it.
 */
async function loadSsh2(): Promise<typeof Ssh2Mod> {
  const mod = await import('ssh2')
  return 'default' in mod ? mod.default : mod
}

/**
 * Shared SSH connection and authentication options for the VFS and runtime.
 * `privateKey` is a key's own text, offered after the one at
 * `identityFile`; either one given leaves the default keys untried, as
 * asyncssh's explicit `client_keys` does. A `privateKey` also leaves the
 * SSH agent untried; an `identityFile` with its public key beside it
 * (`<path>.pub`) has the agent offer only that key, as OpenSSH's
 * `IdentitiesOnly` does. With `knownHosts`, the server's host key must be
 * one that file lists for `hostname ?? host`.
 */
export async function connectOptions(
  host: string,
  hostname: string | undefined,
  port: number | undefined,
  username: string | undefined,
  identityFile: string | undefined,
  timeout: number,
  password?: string,
  passphrase?: string,
  privateKey?: string,
  knownHosts?: string,
): Promise<ConnectConfig> {
  const user = username ?? userInfo().username
  const options: ConnectConfig = {
    host: hostname ?? host,
    port: port ?? 22,
    username: user,
    readyTimeout: timeout * 1000,
  }
  const methods: AnyAuthMethod[] = [{ type: 'none', username: user }]
  const named = identityFile === undefined ? undefined : expandHome(identityFile)
  if (knownHosts !== undefined) {
    const { trusted, revoked } = await knownHostKeys(
      expandHome(knownHosts),
      hostname ?? host,
      port ?? 22,
    )
    options.hostVerifier = (key: Buffer) =>
      trusted.some((known) => known.equals(key)) && !revoked.some((known) => known.equals(key))
    const types = new Set(
      trusted
        .filter((key) => !revoked.some((known) => known.equals(key)))
        .flatMap((key) => {
          const type = key.subarray(4, 4 + key.readUInt32BE(0)).toString()
          return type === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'] : [type]
        }),
    )
    const offered = HOST_KEY_ALGORITHMS.filter((type) => types.has(type))
    if (offered.length > 0) options.algorithms = { serverHostKey: offered }
  }
  const agent = process.env.SSH_AUTH_SOCK
  if (agent && privateKey === undefined) {
    methods.push({
      type: 'agent',
      username: user,
      agent: named === undefined ? agent : await agentFor(agent, `${named}.pub`),
    })
  }
  const paths =
    named === undefined
      ? privateKey === undefined
        ? ['id_ed25519', 'id_ecdsa', 'id_rsa', 'id_dsa'].map((key) =>
            resolve(homedir(), '.ssh', key),
          )
        : []
      : [named]
  for (const path of paths) {
    let key: Buffer
    try {
      key = await readFile(path)
    } catch (error) {
      if (identityFile !== undefined) throw error
      logger.debug?.(`skipping default ssh key ${path}: ${String(error)}`)
      continue
    }
    methods.push({
      type: 'publickey',
      username: user,
      key,
      ...(passphrase === undefined ? {} : { passphrase }),
    })
  }
  if (privateKey !== undefined) {
    methods.push({
      type: 'publickey',
      username: user,
      key: privateKey,
      ...(passphrase === undefined ? {} : { passphrase }),
    })
  }
  if (password !== undefined) methods.push({ type: 'password', username: user, password })
  options.authHandler = methods
  return options
}

function expandHome(path: string): string {
  if (path === '~') return homedir()
  return path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : path
}

/**
 * The host keys an OpenSSH `known_hosts` file at `path` lists for `name` on
 * `port`, as asyncssh matches them: `[name]:port` off port 22, then the bare
 * name when that finds none, keeping what `[name]:port` revokes; comma-separated `*`/`?` patterns, where a match
 * of a `!` pattern leaves the line out; `|1|` hashed names. Only names
 * match, not the server's address. `@cert-authority` lines count as found
 * but trust no key, as ssh2 checks no host certificate; a line whose key
 * does not parse is skipped.
 */
async function knownHostKeys(
  path: string,
  name: string,
  port: number,
): Promise<{ trusted: Buffer[]; revoked: Buffer[] }> {
  const { utils } = await loadSsh2()
  const entries = (await readFile(path))
    .toString()
    .split(/\r?\n/)
    .flatMap((line) => {
      const fields = line.trim().split(/\s+/)
      if (fields[0] === undefined || fields[0] === '' || fields[0].startsWith('#')) return []
      const marker = fields[0].startsWith('@') ? fields.shift() : undefined
      const [patterns = '', type = '', text = ''] = fields
      const parsed = utils.parseKey(`${type} ${text}`)
      if (parsed instanceof Error || Array.isArray(parsed)) return []
      return [{ marker, patterns, key: parsed.getPublicSSH() }]
    })
  const lookup = (value: string): { trusted: Buffer[]; revoked: Buffer[]; found: boolean } => {
    const hits = entries.filter((entry) => hostMatches(entry.patterns, value))
    return {
      trusted: hits.filter((entry) => entry.marker === undefined).map((entry) => entry.key),
      revoked: hits.filter((entry) => entry.marker === '@revoked').map((entry) => entry.key),
      found: hits.some((entry) => entry.marker !== '@revoked'),
    }
  }
  const withPort = port === 22 ? undefined : lookup(`[${name}]:${String(port)}`)
  const { trusted, revoked } = withPort?.found === true ? withPort : lookup(name)
  return { trusted, revoked: [...(withPort?.revoked ?? []), ...revoked] }
}

/**
 * Whether a `known_hosts` host field matches `value`: a `|1|` hashed name,
 * or comma-separated `*`/`?` patterns of which one matches and no `!` one.
 */
function hostMatches(patterns: string, value: string): boolean {
  if (patterns.startsWith('|1|')) {
    const [salt = '', hash = ''] = patterns.slice(3).split('|')
    return createHmac('sha1', Buffer.from(salt, 'base64')).update(value).digest('base64') === hash
  }
  let positive = false
  for (const pattern of patterns.split(',')) {
    const negated = pattern.startsWith('!')
    const glob = negated ? pattern.slice(1) : pattern
    const regex = new RegExp(
      `^${glob
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.')}$`,
    )
    if (!regex.test(value)) continue
    if (negated) return false
    positive = true
  }
  return positive
}

/**
 * The error a refused connection rejects with: ssh2's refusal of the host
 * key worded as asyncssh words it, any other error as it came.
 */
export function hostKeyError(error: Error, host: string): Error {
  return error.message === 'Host denied (verification failed)'
    ? new Error(`Host key is not trusted for host ${host}`)
    : error
}

/**
 * The SSH agent at `socket`, offering only the key whose public half is in
 * `publicPath`; the whole agent when there is no such file. One that does
 * not parse fails, as asyncssh's `agent_identities` does.
 */
async function agentFor(socket: string, publicPath: string): Promise<string | BaseAgent> {
  let text: Buffer
  try {
    text = await readFile(publicPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    logger.debug?.(`offering every agent key, no ${publicPath}`)
    return socket
  }
  const ssh2 = await loadSsh2()
  const own = ssh2.utils.parseKey(text)
  if (own instanceof Error) throw new Error(`${publicPath}: ${own.message}`)
  const blob = own.getPublicSSH()
  const inner = ssh2.createAgent(socket) as BaseAgent<ParsedKey>
  class OwnKeyAgent extends ssh2.BaseAgent<ParsedKey> {
    getIdentities(cb: IdentityCallback<ParsedKey>): void {
      inner.getIdentities((err, keys) => {
        if (err) cb(err)
        else
          cb(
            undefined,
            (keys ?? []).filter((key) => 'getPublicSSH' in key && key.getPublicSSH().equals(blob)),
          )
      })
    }

    sign(
      pubKey: ParsedKey,
      data: Buffer,
      options: SigningRequestOptions | SignCallback,
      cb?: SignCallback,
    ): void {
      if (typeof options === 'function') inner.sign(pubKey, data, options)
      else inner.sign(pubKey, data, options, cb)
    }
  }
  return new OwnKeyAgent()
}
