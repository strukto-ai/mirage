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

import type { Socket } from 'node:net'
import { SMTPServer } from 'smtp-server'
import type { SMTPServerSession } from 'smtp-server'
import { bindHost } from '../kit/typescript/index.ts'
import type { Identity, MailBackend } from './backend.ts'
import { queue } from './queue.ts'

// Submission, not relay: a login is checked by the backend's rule, the one
// IMAP's LOGIN and AUTHENTICATE use, so a send and the read that checks for it
// land in one world; what a submitted message does is the backend's too.

function addressUser(raw: string): string {
  const at = raw.indexOf('<')
  const inner = at === -1 ? raw : raw.slice(at + 1, raw.indexOf('>', at))
  return inner.trim()
}

const sessions = new WeakMap<SMTPServerSession, Identity>()

export function startSmtpServer(
  arm: MailBackend,
  port: number,
): Promise<{ server: SMTPServer; port: number; close: () => Promise<void> }> {
  // Tracked for teardown, for the reason the IMAP side tracks its own.
  const open = new Set<Socket>()
  const server = new SMTPServer({
    authOptional: false,
    // An XOAUTH2 bearer token stands where the password does.
    authMethods: arm.voice.smtpAuthMethods,
    disabledCommands: ['STARTTLS'],
    logger: false,
    onAuth: (auth, session, callback) => {
      const user = auth.username ?? ''
      const oauth = auth.method === 'XOAUTH2'
      const secret = (oauth ? auth.accessToken : auth.password) ?? ''
      if (user === '' || secret === '') {
        callback(new Error('smtp: a username and password are required'))
        return
      }
      const mechanism = oauth ? 'XOAUTH2' : auth.method === 'LOGIN' ? 'LOGIN' : 'PLAIN'
      void arm
        .signIn(user, secret, mechanism)
        .then((found) => {
          if (typeof found === 'string') {
            const { code, text } = arm.voice.smtpRefusal(mechanism, found)
            callback(Object.assign(new Error(text), { responseCode: code }))
            return
          }
          sessions.set(session, found)
          callback(null, { user })
        })
        .catch((err: unknown) => {
          callback(err instanceof Error ? err : new Error(String(err)))
        })
    },
    onData: (stream, session, callback) => {
      const chunks: Buffer[] = []
      stream.on('data', (chunk: Buffer) => chunks.push(chunk))
      stream.on('end', () => {
        const identity = sessions.get(session)
        if (identity === undefined) {
          callback(new Error('smtp: not authenticated'))
          return
        }
        const raw = Buffer.concat(chunks)
        const recipients = session.envelope.rcptTo.map((one) => addressUser(one.address))
        void queue
          .enqueue(identity.run, () => arm.submit(identity, raw, recipients))
          .then(
            () => {
              callback(null)
            },
            (err: unknown) => {
              callback(err instanceof Error ? err : new Error(String(err)))
            },
          )
      })
    },
  })
  return new Promise((resolve) => {
    server.server.on('connection', (socket: Socket) => {
      open.add(socket)
      socket.on('close', () => open.delete(socket))
    })
    server.listen(port, bindHost(), () => {
      const address = server.server.address()
      if (address === null || typeof address === 'string') throw new Error('smtp: no port')
      resolve({
        server,
        port: address.port,
        close: async () => {
          // Same trap as the IMAP side, one wrapper down: SMTPServer holds a
          // net.Server on `.server`, and that is where the open sockets are.
          // net.Server has no closeAllConnections -- that one is http.Server's
          // -- so the sockets are tracked and destroyed instead.
          await new Promise<void>((done) => {
            server.close(() => {
              done()
            })
            for (const socket of open) socket.destroy()
            open.clear()
          })
        },
      })
    })
  })
}
