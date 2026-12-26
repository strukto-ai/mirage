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

import { BackendClient } from '../api/base.ts'
import { DEFAULT_TIMEOUT } from '../api/constants.ts'
import { missingPeer } from '../../utils/optional_peer.ts'
import type { ImapFlow } from 'imapflow'
import { judgeSocket } from '../../io/web/network.ts'
import { RequestClients } from '../../io/web/request.ts'
import { getLogger } from '../../utils/log.ts'
import { accessTokenOf, type EmailConfig } from './config.ts'

const logger = getLogger('mirage.core.email.client')

export class EmailClient extends BackendClient {
  readonly config: EmailConfig
  private readonly clients = new RequestClients<ImapFlow>()

  constructor(config: EmailConfig) {
    super()
    this.config = config
  }

  /**
   * The connected IMAP client, connecting on first use and again after the
   * last one failed. imapflow emits `error` when its socket times out, resets
   * or fails outside a command, and Node throws an `error` event nobody
   * listens for, which would end the process and every mount in it; the
   * listener keeps the failure on this client and drops it, as `close` does,
   * so the next access connects afresh instead of reusing a dead socket.
   */
  async getImap(): Promise<ImapFlow> {
    // An edge isolate opens the socket past its fetch guard, so the network
    // rule is asked here; elsewhere this is a no-op.
    judgeSocket(this.config.imapHost, this.config.imapPort)
    return this.clients.get((drop) => this.connect(drop))
  }

  private async connect(drop: () => void): Promise<ImapFlow> {
    const mod = (await import('imapflow').catch(
      missingPeer({ feature: 'EmailClient', packageName: 'imapflow' }),
    )) as unknown as { ImapFlow: typeof ImapFlow }
    const timeoutMs = (this.config.timeout ?? DEFAULT_TIMEOUT) * 1000
    // An access token signs in with SASL XOAUTH2, the one OAuth mechanism
    // Outlook offers, asked for as this connection opens.
    const accessToken = await accessTokenOf(this.config)
    const client = new mod.ImapFlow({
      host: this.config.imapHost,
      port: this.config.imapPort,
      secure: this.config.useSsl,
      auth:
        accessToken === null
          ? { user: this.config.username, pass: this.config.password ?? '' }
          : { user: this.config.username, accessToken },
      logger: false,
      connectionTimeout: timeoutMs,
      greetingTimeout: timeoutMs,
      socketTimeout: timeoutMs,
    })
    client.on('error', drop)
    client.on('close', drop)
    await client.connect()
    return client
  }

  override async close(): Promise<void> {
    const current = this.clients.take()
    if (current === null) return
    try {
      const c = await current
      await c.logout()
    } catch (err) {
      logger.debug?.(`imap: closing the connection failed ${String(err)}`)
    }
  }
}
