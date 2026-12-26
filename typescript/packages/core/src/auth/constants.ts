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

import type { ConnectionProvider } from './types.ts'

const CONNECTION_AUTH_TYPES = ['bearer', 'header', 'basic'] as const

export const CONNECTION_PROVIDERS: ReadonlyMap<string, ConnectionProvider> = new Map<
  string,
  ConnectionProvider
>([
  ['airtable', { credential: 'token', cli: 'airtable', mount: ['base_ids'], tool: ['base_ids'] }],
  ['discord', { credential: 'token', cli: 'discord', mount: ['start_time', 'end_time'] }],
  [
    'github',
    { credential: 'token', cli: 'gh', mount: ['owner', 'repo', 'ref'], tool: ['repo', 'branch'] },
  ],
  [
    'graphql',
    {
      credential: 'token',
      endpoints: ['base_url'],
      tool: ['schema_sdl'],
      authTypes: CONNECTION_AUTH_TYPES,
    },
  ],
  ['linear', { credential: 'api_key', cli: 'linear', mount: ['team_ids'], tool: ['team_ids'] }],
  [
    'mcp',
    { credential: 'token', endpoints: ['url'], mount: ['view'], authTypes: CONNECTION_AUTH_TYPES },
  ],
  ['notion', { credential: 'api_key', cli: 'ntn', mount: [] }],
  [
    'openapi',
    {
      credential: 'token',
      endpoints: ['spec', 'base_url'],
      tool: ['tags', 'operations', 'unsupported'],
      authTypes: CONNECTION_AUTH_TYPES,
    },
  ],
  ['slack', { credential: 'token', cli: 'slack', mount: ['start_time', 'end_time'] }],
])
export const CONNECTION_SECRETS: ReadonlySet<string> = new Set([
  'app.private_key',
  ...Array.from(CONNECTION_PROVIDERS.values(), (p) => p.credential),
])
