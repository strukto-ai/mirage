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

import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, expect, it } from 'vitest'
import { parseConfigWithSchema } from '../../vfs/secrets.ts'
import { HTTPConfig } from './config.ts'
import { HTTPClient } from './http.ts'

class Client extends HTTPClient<HTTPConfig> {
  async get(path: string, headers: Readonly<Record<string, string>> = {}): Promise<void> {
    await this.request('GET', `${this.config.baseUrl}${path}`, [], headers, null)
  }

  protected override httpError(_status: number, body: string): Error {
    return new Error(body)
  }
}

let stop: (() => void) | null = null
afterEach(() => {
  stop?.()
  stop = null
})

/** Grants `token-1`, `token-2` and so on, answers 401 for one in `expired`, and quotes a credential back at `/quote`, after `release` at `/held`. */
async function served() {
  const expired = new Set<string>()
  let reach: () => void = () => undefined
  let release: () => void = () => undefined
  const reached = new Promise<void>((resolve) => (reach = resolve))
  const released = new Promise<void>((resolve) => (release = resolve))
  let issued = 0
  const http = createServer((req, res) => {
    void (async () => {
      if (req.url === '/token') {
        issued += 1
        res.end(JSON.stringify({ access_token: `token-${String(issued)}` }))
        return
      }
      const bearer = req.headers.authorization ?? ''
      if (req.url === '/held') {
        reach()
        await released
      } else if (expired.has(bearer)) {
        res.writeHead(401).end()
        return
      }
      if (req.url === '/fine') res.end()
      else res.writeHead(400).end(`no ${req.headers.cookie ?? bearer}`)
    })()
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  stop = () => {
    http.closeAllConnections()
    http.close()
  }
  const url = `http://127.0.0.1:${String((http.address() as AddressInfo).port)}`
  return { url, expired, reached, release, issued: () => issued }
}

it('hides the token its own request sent, however many were renewed since', async () => {
  const service = await served()
  const oauth = { client_id: 'c', client_secret: 's', token_url: `${service.url}/token` }
  const client = new Client(parseConfigWithSchema(HTTPConfig, { base_url: service.url, oauth }))
  const held = client.get('/held').catch((error: unknown) => error)
  await service.reached
  for (const old of ['token-1', 'token-2']) {
    service.expired.add(`Bearer ${old}`)
    await client.get('/fine')
  }
  expect(service.issued()).toBe(3)
  service.release()
  expect(await held).toEqual(new Error('no ***'))
})

it('hides a cookie a call was given', async () => {
  const { url } = await served()
  const client = new Client(parseConfigWithSchema(HTTPConfig, { base_url: url }))
  await expect(client.get('/quote', { Cookie: 'session=abc' })).rejects.toEqual(new Error('no ***'))
})
