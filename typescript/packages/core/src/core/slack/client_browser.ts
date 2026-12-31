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

import { ProxyEndpoint, type ProxyOptions } from '../api/proxy.ts'
import { headerSecrets } from '../api/errors.ts'
import { HttpSlackTransport } from './transport.ts'

/** Slack through the host's own proxy, which holds the token. */
export class BrowserSlackTransport extends HttpSlackTransport {
  private readonly proxy: ProxyEndpoint

  constructor(opts: ProxyOptions) {
    super({ token: '', ...(opts.timeout === undefined ? {} : { timeout: opts.timeout }) })
    this.proxy = new ProxyEndpoint('BrowserSlackTransport', opts)
  }

  protected override baseUrl(): string {
    return this.proxy.url()
  }

  protected override authHeaders(): Promise<Record<string, string>> {
    return this.proxy.headers()
  }

  protected override credentials(auth: Record<string, string> = {}): string[] {
    return headerSecrets(auth)
  }

  /** The proxy's token decides, so a search is always worth a try. */
  override searchAvailable(): boolean {
    return true
  }
}
