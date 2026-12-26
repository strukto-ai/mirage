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

import type * as z from 'zod'
import type { SecretRef } from '../secrets/config.ts'
import type { JsonValue } from '../types.ts'

/** The credential and public settings each consumer may use. */
export interface ConnectionProvider {
  readonly credential: string
  readonly cli?: string
  /** Omit for tool-only providers. An empty array allows a mount with no settings. */
  readonly mount?: readonly string[]
  readonly tool?: readonly string[]
  readonly endpoints?: readonly string[]
  /** HTTP authentication choices in order, with the default first. */
  readonly authTypes?: readonly [string, ...string[]]
}

/** Credentials a trusted host supplies to matching tools and mounts. */
export interface Connection {
  readonly type: string
  readonly fields: Readonly<Record<string, JsonValue>>
}

type Secret = string | z.input<typeof SecretRef>

interface Token {
  type: 'token'
  token: Secret
}
interface ApiKey {
  type: 'api_key'
  api_key: Secret
}
interface GitHubApp {
  type: 'github_app'
  app_id: string | number
  installation_id: number
  private_key: Secret
  repositories?: readonly string[]
  permissions?: Readonly<Record<string, string>>
}
interface Bearer {
  type: 'bearer'
  token: Secret
}
interface Header {
  type: 'header'
  name: string
  token: Secret
}
interface Basic {
  type: 'basic'
  username: string
  token: Secret
}
interface OAuth2 {
  type: 'oauth2'
  client_id: string
  client_secret?: Secret
  refresh_token?: Secret
  token_url?: string
  scope?: string
}

/** One per-instance SDK credential. Only secret fields take pointers. */
export type Auth = Token | ApiKey | GitHubApp | Bearer | Header | Basic | OAuth2
