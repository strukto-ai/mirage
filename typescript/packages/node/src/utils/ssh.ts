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

import { readFile } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { resolve } from 'node:path'
import { debuglog } from 'node:util'
import type {
  AnyAuthMethod,
  BaseAgent,
  ConnectConfig,
  IdentityCallback,
  ParsedKey,
  SignCallback,
  SigningRequestOptions,
} from 'ssh2'

/**
 * Shared SSH connection and authentication options for the VFS and runtime.
 * `privateKey` is a key's own text, offered after the one at
 * `identityFile`; either one given leaves the default keys untried, as
 * asyncssh's explicit `client_keys` does. A `privateKey` also leaves the
 * SSH agent untried; an `identityFile` with its public key beside it
 * (`<path>.pub`) has the agent offer only that key, as OpenSSH's
 * `IdentitiesOnly` does.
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
): Promise<ConnectConfig> {
  const user = username ?? userInfo().username
  const options: ConnectConfig = {
    host: hostname ?? host,
    port: port ?? 22,
    username: user,
    readyTimeout: timeout * 1000,
  }
  const methods: AnyAuthMethod[] = [{ type: 'none', username: user }]
  const named =
    identityFile === undefined
      ? undefined
      : identityFile === '~'
        ? homedir()
        : identityFile.startsWith('~/')
          ? resolve(homedir(), identityFile.slice(2))
          : identityFile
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
      debuglog('mirage')('skipping default ssh key %s: %s', path, error)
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
    debuglog('mirage')('offering every agent key, no %s', publicPath)
    return socket
  }
  const ssh2 = await import('ssh2')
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
