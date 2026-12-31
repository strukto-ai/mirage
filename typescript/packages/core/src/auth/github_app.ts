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

import type { GitHubAppAuth } from './github_config.ts'
import { pkcs8Key } from './pkcs8.ts'
import { urlsafeEncode } from '../stdlib/base64.ts'

// GitHub refuses an App JWT that lives longer than ten minutes, and checks
// `iat` against its own clock, so the JWT is backdated a minute and expires
// in nine: a host clock a little off either way still mints.
const JWT_BACKDATE = 60
const JWT_LIFETIME = 540
// An installation token lasts an hour. It is replaced five minutes before
// it expires, so a call that starts on an old token still finishes on it.
export const REFRESH_MARGIN = 300

/** A token and its expiry, in epoch seconds. */
export type MintedToken = [token: string, expires: number]

/**
 * The JWT an App signs to mint installation tokens: RS256, issued by the App.
 *
 * Args:
 *   app (GitHubAppAuth): the App, its ID and private key.
 *   now (number): the clock, in epoch seconds.
 */
export async function appJwt(app: GitHubAppAuth, now: number = Date.now() / 1000): Promise<string> {
  const issued = Math.floor(now)
  const claims = {
    iat: issued - JWT_BACKDATE,
    exp: issued + JWT_LIFETIME,
    iss: String(app.appId),
  }
  const encoder = new TextEncoder()
  const signed = [{ alg: 'RS256', typ: 'JWT' }, claims]
    .map((part) => urlsafeEncode(encoder.encode(JSON.stringify(part))))
    .join('.')
  const rs256 = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
  const pem = pkcs8Key(app.privateKey)
  const key = await crypto.subtle.importKey('pkcs8', pem, rs256, false, ['sign'])
  const signature = await crypto.subtle.sign(rs256.name, key, encoder.encode(signed))
  return `${signed}.${urlsafeEncode(new Uint8Array(signature))}`
}

/**
 * The current installation token of one App installation, shared by every
 * account riding the same transport, so they mint one token between them.
 */
export class AppTokens {
  private current: MintedToken | null = null
  // One mint at a time: concurrent first calls wait for the token the first
  // one mints instead of each minting their own.
  private pending: Promise<string> | null = null

  constructor(readonly app: GitHubAppAuth) {}

  /**
   * The cached token, or a new one from `mint` when there is none or it is
   * within five minutes of expiring.
   *
   * Args:
   *   mint (() => Promise<MintedToken>): mints a token, returning it and its
   *     expiry in epoch seconds.
   */
  async token(mint: () => Promise<MintedToken>): Promise<string> {
    const current = this.current
    if (current !== null && Date.now() / 1000 < current[1] - REFRESH_MARGIN) return current[0]
    if (this.pending !== null) return this.pending
    this.pending = mint()
      .then((minted) => {
        this.current = minted
        return minted[0]
      })
      .finally(() => {
        this.pending = null
      })
    return this.pending
  }
}
