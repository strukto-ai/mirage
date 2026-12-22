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

import { parseConfig, schemaBeside } from '../../engine/index.ts'

export const config = parseConfig({
  service: 'slack',
  schema: schemaBeside(import.meta.url),
  defaultPort: 5097,
  tenantKind: 'pk-column',
  tenantFromBearer: true,
  // One workspace is reached with two tokens: `xoxb-<id>` for most methods and
  // `xoxp-<id>` for search.*, because real Slack requires a user token to
  // search. Taking the bearer verbatim would make those two different tenants
  // and every search would read an empty workspace, so the actor type is
  // stripped and both spellings land on the same one. A user token may name
  // its holder after a dot (`xoxp-<id>.<user>`, see holderOf), which is not
  // part of the workspace either.
  tenantTokenPattern: '^xox[a-z]-([^.]+)(?:\\.[A-Z0-9_]+)?$',
  // Per-kind, NOT the engine's global default: chat.postMessage's ts counter was
  // its own `postSeq` in the sim this replaces, so sharing one counter with
  // the pin ids made the first posted message land on .000002 whenever a pin
  // was created first. The ts is printed verbatim in goldens.
  mintSharing: 'per-kind',
})

// chat.postMessage assigns synthetic, deterministic ts values so the write
// commands produce byte-identical output on both hosts. The counter is the
// run's minter, so it resets with /reset exactly as the old module-level
// postSeq did. A world that sets its clock gets that clock's time instead of the
// base, as real Slack stamps the time of posting.
export const POST_TS_BASE = 1775000000
export const BOT_USER_ID = 'UBOT'
// Who auth.test says holds a token that names no user, whose writes are made as
// BOT_USER_ID (personOf).
export const BOT_ID = 'BBOT'
export const BOT_USER_NAME = 'mirage-integ'
export const TEAM_ID = 'T1'
export const TEAM_NAME = 'Kestrel'
