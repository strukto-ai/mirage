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

import { join } from 'node:path'
import { Duplex } from 'node:stream'
import type { Command } from 'commander'
import { type DaemonClient, makeClient, requestFailed } from './client.ts'
import { fail } from './output.ts'

/**
 * Carry SSH to a workspace over the server's HTTPS port, on stdio: for
 * `ssh -o ProxyCommand="mirage ssh-proxy %r" <id>@mirage`. The login is this
 * CLI's token, so no SSH key and no SSH port are needed.
 */
export function registerSshProxyCommand(program: Command): void {
  program
    .command('ssh-proxy')
    .argument('<workspace>', 'The workspace to log in to')
    .description("Carry SSH to a workspace over the server's HTTPS port, on stdio.")
    .action(sshProxyCmd)
}

/**
 * Serve a workspace to `codex exec-server forward` on a local port: for
 * `codex exec-server forward --connect ws://HOST:PORT`. Each connection is
 * relayed to the server's codex-exec route with this CLI's token, which
 * forward cannot send itself. Keep it on loopback.
 */
export function registerCodexExecCommand(program: Command): void {
  program
    .command('codex-exec')
    .argument('<workspace>', 'The workspace to serve')
    .option('--listen <address>', 'HOST:PORT to accept codex exec-server forward on', '127.0.0.1:0')
    .description('Serve a workspace to `codex exec-server forward` on a local port.')
    .action(codexExecCmd)
}

async function sshProxyCmd(workspace: string): Promise<void> {
  const client = makeClient()
  try {
    await client.ensureRunning({ allowSpawn: true })
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
  await proxySsh(client, workspace)
}

/**
 * Carry SSH to `workspace` on stdio through the server's `/ssh` route, or
 * serve it here over the server's API where the server carries no SSH of
 * its own (`serveHere`), on `socket` in place of stdio if given.
 */
export async function proxySsh(
  client: DaemonClient,
  workspace: string,
  socket?: Duplex,
): Promise<void> {
  const base = client.settings.url
  const token = await client.token()
  const url = `ws${base.slice('http'.length)}/v1/workspaces/${encodeURIComponent(workspace)}/ssh`
  const headers: Record<string, string> = token === '' ? {} : { Authorization: `Bearer ${token}` }
  const { TunnelConnectFailed, TunnelRefused, relaySsh } =
    await import('@struktoai/mirage-server/ssh/relay')
  const { servesOverHttp } = await import('./ssh_http.ts')
  try {
    await relaySsh(url, headers)
  } catch (error) {
    if (error instanceof TunnelRefused) {
      // A server that carries no SSH of its own is served SSH here, over
      // its API: the relay read nothing of stdin before it was refused.
      if (await servesOverHttp(client, workspace, error.status)) {
        await serveHere(client, workspace, socket)
        return
      }
      fail(`ssh-proxy: ${error.message}`)
    }
    if (error instanceof TunnelConnectFailed) throw requestFailed(base, error)
    throw error
  }
}

/**
 * Serve SSH on stdio here, each line over the server's API, with this
 * machine's Mirage host key. OpenSSH ends its ProxyCommand with SIGHUP,
 * which ends the connection, so each channel still stops its line and
 * deletes its session before the process exits.
 */
async function serveHere(
  client: DaemonClient,
  workspace: string,
  socket: Duplex = Duplex.from({ readable: process.stdin, writable: process.stdout }),
): Promise<void> {
  const [{ serveSshOverHttp }, { loadHostKey }, { defaultSSHDir }, { HOST_KEY_NAME }, ssh2] =
    await Promise.all([
      import('./ssh_http.ts'),
      import('@struktoai/mirage-server/ssh/keys'),
      import('@struktoai/mirage-server/ssh/config'),
      import('@struktoai/mirage-server/ssh/constants'),
      import('ssh2'),
    ])
  const hostKey = await loadHostKey(join(defaultSSHDir(), HOST_KEY_NAME), ssh2.default.utils)
  const hangUp = (): void => {
    socket.destroy()
  }
  process.once('SIGHUP', hangUp)
  try {
    await serveSshOverHttp({ client, workspace, socket, hostKey })
  } finally {
    process.off('SIGHUP', hangUp)
  }
}

async function codexExecCmd(workspace: string, opts: { listen: string }): Promise<void> {
  const at = opts.listen.lastIndexOf(':')
  const host = opts.listen.slice(0, at)
  const port = opts.listen.slice(at + 1)
  if (at <= 0 || !/^\d+$/.test(port)) fail('codex-exec: --listen takes HOST:PORT')
  const client = makeClient()
  try {
    await client.ensureRunning({ allowSpawn: true })
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
  const base = client.settings.url
  const url = `ws${base.slice('http'.length)}/v1/workspaces/${encodeURIComponent(workspace)}/codex-exec`
  const { relayCodex } = await import('@struktoai/mirage-server/ssh/relay')
  await relayCodex(host.replace(/^\[|\]$/g, ''), Number(port), url, () => client.token())
}
