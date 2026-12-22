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

import { SeedError, select, update } from '../../engine/index.ts'
import type { Sim } from '../../engine/index.ts'
import { config } from './config.ts'
import { fileBytes } from './reads.ts'
import { slackRoutes } from './routes.ts'
import { fail, isZone, requestToken, requestTokenReadsBody } from './wire.ts'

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
  requestTokenReadsBody,
  unknownTenant: () => fail('invalid_auth'),
  seedRoots: { channels: 'Channel', dms: 'Channel', files: 'SlackFile', shares: 'SlackShare' },
  // size and timestamp are DERIVED, so the fixture does not state them and
  // cannot go stale: timestamp is the message ts floored, and size is the byte
  // length of the content, which for a contentPath row is a file of the world
  // and would silently disagree with a number baked into the fixture. That
  // file's bytes are kept in the row's blob, so the run serves them with no
  // file to read; a rows call carries no files, so one it writes is refused.
  afterRows: (sql, tenant, written) => {
    // A world that misspells a zone is refused, not the calls that read it.
    for (const user of select<{ id: string; tz: string }>(
      sql,
      'User',
      'tenant = ? AND tz IS NOT NULL',
      tenant,
    )) {
      if (!isZone(user.tz)) {
        throw new SeedError(`users row ${user.id} names ${user.tz}, which is no time zone`)
      }
    }
    for (const f of select<FileRow>(sql, 'SlackFile', 'tenant = ?', tenant)) {
      let blob = f.blob
      if (blob === null && f.contentPath !== null && f.contentPath !== '') {
        blob = written.files.get(f.contentPath) ?? null
        if (blob === null) {
          throw new SeedError(
            written.reset
              ? `files row ${f.id} names ${f.contentPath}, a file its world has not`
              : `files row ${f.id} names ${f.contentPath}, and a rows call carries no files: give its bytes as blob`,
          )
        }
      }
      update(
        sql,
        'SlackFile',
        {
          ...(blob === f.blob ? {} : { blob }),
          size: fileBytes({ content: f.content, blob }).length,
          timestamp: Math.floor(Number(f.messageTs)),
        },
        { tenant, id: f.id },
      )
    }
  },
  routes: slackRoutes,
}
