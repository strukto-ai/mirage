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

import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthTokens,
} from '@modelcontextprotocol/client'
import { operationSpan } from '../../observe/trace.ts'
import { isSystemClock, SystemClock, type Clock } from '../../utils/clock.ts'
import { abortable } from '../../stdlib/asyncio.ts'

/**
 * Caches a short-lived access token, refreshing before expiry.
 *
 * Subclasses implement `refreshPair` with their provider's grant. An
 * in-flight refresh is shared so concurrent callers cost one round-trip,
 * and `bufferSeconds` refreshes early so a token never expires
 * mid-request.
 *
 * Expiry is read on `clock`, which also times the waits between retries of
 * the calls the manager signs. A mount hands it the workspace's clock
 * through `bindClock` and gives it back through `releaseClock`; absent is
 * the system clock.
 */
export abstract class TokenManager {
  private accessToken: string | null = null
  private expiresAt = 0
  protected generation = 0
  private inflight: { token: Promise<string>; signal: AbortSignal | undefined } | null = null
  private readonly bufferSeconds: number
  clock: Clock
  /** Seconds a call the manager signs may stall; absent is the client default. */
  readonly timeout: number | undefined
  private readonly holders = new Set<unknown>()

  constructor(bufferSeconds = 300, clock?: Clock, timeout?: number) {
    this.bufferSeconds = bufferSeconds
    this.clock = clock ?? new SystemClock()
    this.timeout = timeout
  }

  /**
   * Read expiry and time retry waits on `clock` while `owner` holds the
   * manager. A workspace holds it from the moment its mounts take its clock
   * until it unmounts the VFS or closes; holding again, or letting go twice,
   * changes nothing. Expiry and waits can follow one clock only, so while
   * another owner holds the manager a different clock is refused; two system
   * clocks agree. A refreshed token's expiry was read on the clock it
   * replaces, so it is dropped and the next call refreshes; a seeded token
   * that never expires is kept.
   *
   * @param owner who holds it, released by the same key.
   * @throws Error when another owner holds the manager on another clock.
   */
  bindClock(clock: Clock, owner: unknown): void {
    const same = clock === this.clock || (isSystemClock(clock) && isSystemClock(this.clock))
    if (!same) {
      if ([...this.holders].some((held) => held !== owner)) {
        throw new Error(
          'this client is held by a workspace on another clock; ' +
            'unmount or uninstall it there, or give both one clock',
        )
      }
      this.clock = clock
      if (this.expiresAt !== Number.POSITIVE_INFINITY) this.expiresAt = 0
    }
    this.holders.add(owner)
  }

  /** Let `owner` go; once none holds, another clock may bind. */
  releaseClock(owner: unknown): void {
    this.holders.delete(owner)
  }

  /** Fetch a fresh token as `[accessToken, expiresInSeconds]`. */
  protected abstract refreshPair(): Promise<[string, number]>

  /**
   * Cache a newly issued token with its expiration time.
   * `expiresAt` is epoch seconds after which `getToken` refreshes again;
   * pass `Number.POSITIVE_INFINITY` for a token the manager can never
   * replace itself.
   */
  protected seed(token: string, expiresAt: number): void {
    this.accessToken = token
    this.expiresAt = expiresAt
    this.generation += 1
  }

  /** A late 401 must leave a newer grant intact, even if the provider issued the same token twice. */
  expire(generation: number): void {
    if (generation !== this.generation) return
    this.accessToken = null
    this.expiresAt = 0
  }

  /**
   * The token, refreshed when it is due. `signal` is the waiting call's: its
   * stop ends its own wait, and a refresh it started answers to it.
   */
  async getToken(signal?: AbortSignal): Promise<string> {
    for (;;) {
      if (this.accessToken !== null && this.clock.now() < this.expiresAt) {
        return this.accessToken
      }
      const shared = this.inflight
      if (shared === null) break
      // A waiter's own stop ends its wait alone. The refresh answers to the
      // call that started it: when that call stopped, a waiter still running
      // refreshes for itself, as the next one to take Python's lock does.
      try {
        return await abortable(shared.token, signal)
      } catch (err) {
        if (shared.signal?.aborted !== true || signal?.aborted === true) throw err
        if (this.inflight === shared) this.inflight = null
      }
    }
    const own = { token: this.refresh(), signal }
    this.inflight = own
    try {
      return await own.token
    } finally {
      if (this.inflight === own) this.inflight = null
    }
  }

  private async refresh(): Promise<string> {
    const [token, expiresIn] = await operationSpan('oauth.refresh', {}, () => this.refreshPair())
    this.seed(token, this.clock.now() + expiresIn - this.bufferSeconds)
    return token
  }
}

/**
 * An `OAuthClientProvider` that holds the client registration, tokens and
 * PKCE verifier in memory for the lifetime of a browser session.
 */
export class MemoryOAuthClientProvider implements OAuthClientProvider {
  private _clientInformation: OAuthClientInformationMixed | undefined
  private _tokens: OAuthTokens | undefined
  private _codeVerifier: string | undefined

  constructor(
    private readonly opts: {
      clientMetadata: OAuthClientMetadata
      redirect: (url: URL) => void | Promise<void>
      redirectUrl?: string | URL
    },
  ) {}

  get redirectUrl(): string | URL | undefined {
    return this.opts.redirectUrl
  }

  get clientMetadata(): OAuthClientMetadata {
    return this.opts.clientMetadata
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    return this._clientInformation
  }

  saveClientInformation(info: OAuthClientInformationMixed): void {
    this._clientInformation = info
  }

  tokens(): OAuthTokens | undefined {
    return this._tokens
  }

  saveTokens(tokens: OAuthTokens): void {
    this._tokens = tokens
  }

  redirectToAuthorization(authorizationUrl: URL): void | Promise<void> {
    return this.opts.redirect(authorizationUrl)
  }

  saveCodeVerifier(codeVerifier: string): void {
    this._codeVerifier = codeVerifier
  }

  codeVerifier(): string {
    if (this._codeVerifier === undefined) {
      throw new Error('no code verifier saved')
    }
    return this._codeVerifier
  }

  clearTokens(): void {
    this._tokens = undefined
  }
}
