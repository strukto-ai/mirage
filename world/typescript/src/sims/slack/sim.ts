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

import { select, update } from '../../engine/index.ts'
import type { Sim } from '../../engine/index.ts'
import { config } from './config.ts'
import { fileBytes } from './reads.ts'
import { slackRoutes } from './routes.ts'
import { requestToken } from './wire.ts'

interface FileRow {
  id: string
  content: string
  contentPath: string | null
  blob: Uint8Array | null
  messageTs: string
}

// `dms` are Channel rows too: a DM is a channel with no name and a dmUserId,
// which is why the fixture cannot just call them channels.
export const slackSim: Sim = {
  config,
  requestToken,
  seedRoots: { channels: 'Channel', dms: 'Channel', files: 'SlackFile', shares: 'SlackShare' },
  // size and timestamp are DERIVED, so the fixture does not state them and
  // cannot go stale: timestamp is the message ts floored, and size is the byte
  // length of the content, which for a contentPath row lives on disk and would
  // silently disagree with a number baked into the fixture.
  afterRows: (sql, tenant, written) => {
    for (const f of select<FileRow>(sql, 'SlackFile', 'tenant = ?', tenant)) {
      update(
        sql,
        'SlackFile',
        {
          size: fileBytes(f, written.fixtureRoot).length,
          timestamp: Math.floor(Number(f.messageTs)),
        },
        { tenant, id: f.id },
      )
    }
  },
  routes: slackRoutes,
}
