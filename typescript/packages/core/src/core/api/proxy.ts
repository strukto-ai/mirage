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

import { rstripSlash } from '../../stdlib/str.ts'

export interface ProxyOptions {
  proxyUrl: string
  getHeaders?: () => Promise<Record<string, string>> | Record<string, string>
  timeout?: number
}

/**
 * The host's proxy a page calls in place of a service whose credentials it
 * must not hold.
 */
export class ProxyEndpoint {
  constructor(
    owner: string,
    private readonly opts: ProxyOptions,
  ) {
    // An endpoint is appended to the URL, which a query string or a fragment
    // would silently corrupt.
    const probe = new URL(opts.proxyUrl, 'http://localhost')
    if (probe.search !== '' || probe.hash !== '') {
      throw new Error(
        `${owner}: proxyUrl must not contain a query string or fragment (got: ${opts.proxyUrl})`,
      )
    }
  }

  /** The proxy's address, a relative one read from the page's origin. */
  url(): string {
    const trimmed = rstripSlash(this.opts.proxyUrl)
    if (/^https?:\/\//i.test(trimmed)) return trimmed
    const origin =
      (globalThis as { location?: { origin?: string } }).location?.origin ?? 'http://localhost'
    return `${origin}${trimmed.startsWith('/') ? trimmed : `/${trimmed}`}`
  }

  /** The headers the host adds to each call. */
  async headers(): Promise<Record<string, string>> {
    return (await this.opts.getHeaders?.()) ?? {}
  }
}
