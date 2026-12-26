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

import type { FastifyInstance, FastifyRequest } from 'fastify'
import { type WebSocket, createWebSocketStream } from 'ws'
import { errorResponse, HttpError } from '../errors.ts'
import type { WorkspaceRegistry } from '../registry.ts'
import { serveCodexSocket } from '../ssh/codex.ts'
import type { SSHEndpoint } from '../ssh/types.ts'
import { SSH_FIX } from '../constants.ts'
import { getLogger } from '@struktoai/mirage-core/utils/log'

const logger = getLogger('mirage.server.routers.ssh')

const decoder = new TextDecoder()

interface SshParams {
  id: string
}

interface RouterDeps {
  registry: WorkspaceRegistry
  ssh: SSHEndpoint
}

function sshTunnel(
  deps: RouterDeps,
  socket: WebSocket,
  req: FastifyRequest<{ Params: SshParams }>,
): void {
  const stream = createWebSocketStream(socket)
  const peer = { address: req.ip, port: req.socket.remotePort ?? 0 }
  const local = { address: req.socket.localAddress ?? '', port: req.socket.localPort ?? 0 }
  void import('../ssh/server.ts')
    .then(({ serveTunnel }) =>
      serveTunnel(deps.registry, deps.ssh.config, stream, req.params.id, req.account, peer, local),
    )
    .catch((error: unknown) => {
      logger.warn?.('ssh: tunnel failed', error)
      stream.destroy()
    })
}

function codexExec(
  deps: RouterDeps,
  socket: WebSocket,
  req: FastifyRequest<{ Params: SshParams }>,
): void {
  const entry = deps.registry.visible(req.params.id, req.account)
  if (entry === null) {
    socket.close(1011, 'workspace not found')
    return
  }
  socket.on('error', (err: Error) => {
    logger.debug?.(`codex: socket error on ${entry.id} ${String(err)}`)
  })
  void serveCodexSocket(deps.registry, entry, {
    onMessage: (listener) =>
      socket.on('message', (data: Buffer) => {
        listener(decoder.decode(data))
      }),
    onClose: (listener) => socket.once('close', listener),
    send: (text) =>
      new Promise<void>((resolve) => {
        socket.send(text, (err) => {
          if (err !== undefined)
            logger.debug?.(`codex: socket closed before a message ${String(err)}`)
          resolve()
        })
      }),
    close: (code, reason) => {
      socket.close(code, reason)
    },
  }).catch((error: unknown) => {
    logger.warn?.('codex: connection failed', error)
    socket.terminate()
  })
}

/**
 * Carry one SSH connection to a workspace over a WebSocket. The auth hook
 * has checked the caller's token; the account it names must be allowed the
 * workspace, else the upgrade answers 404 before any SSH. The login needs
 * no key and may only name this workspace. `ssh -o ProxyCommand="mirage
 * ssh-proxy %r"` reaches it. The SSH server is loaded on first use, as the
 * TCP endpoint loads it, so a daemon nobody reaches over SSH never loads ssh2.
 * `/v1/workspaces/:id/codex-exec` serves Codex's exec-server the same way,
 * one JSON-RPC message per WebSocket message: `mirage codex-exec` relays
 * `codex exec-server forward` there with the CLI's token.
 */
export function router(app: FastifyInstance, deps: RouterDeps): void {
  // An upgrade answered over HTTP was refused, maybe by a hook that ran
  // before the WebSocket plugin took charge of its socket (the host check,
  // auth); the socket is no longer the server's, so it is ended here.
  app.addHook('onResponse', (req, _reply, done) => {
    req.raw.socket.destroy()
    done()
  })
  app.get<{ Params: SshParams }>(
    '/v1/workspaces/:id/ssh',
    {
      websocket: true,
      preValidation: async (req, reply) => {
        if (deps.registry.visible(req.params.id, req.account) === null) {
          return errorResponse(reply, new HttpError('not_found', 'workspace not found'))
        }
        try {
          await import('ssh2')
        } catch {
          return errorResponse(
            reply,
            new HttpError('not_supported', 'SSH over HTTPS needs ssh2 next to the server', {
              fix: SSH_FIX,
            }),
          )
        }
      },
    },
    sshTunnel.bind(undefined, deps),
  )
  app.get<{ Params: SshParams }>(
    '/v1/workspaces/:id/codex-exec',
    {
      websocket: true,
      preValidation: async (req, reply) => {
        if (deps.registry.visible(req.params.id, req.account) === null) {
          return errorResponse(reply, new HttpError('not_found', 'workspace not found'))
        }
      },
    },
    codexExec.bind(undefined, deps),
  )
}
