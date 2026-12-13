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

import type { Sim } from '../../engine/index.ts'
import { startMailArms } from '../mail/arms.ts'
import { config } from './config.ts'
import { advanceCounters, forgetCounters, outlookBackend } from './imap.ts'
import { outlookRoutes } from './routes.ts'

// The fixture is the mailbox: its folders (a child folder names its parent),
// its messages as Graph fields, and their attachments with base64 content, so
// a mailbox is seeded the way Graph would answer it and the sim serves the
// rows back through Graph's own query options.
export const outlookSim: Sim = {
  config,
  seedRoots: {
    folders: 'OutlookFolder',
    messages: 'OutlookMessage',
    attachments: 'OutlookAttachment',
  },
  routes: outlookRoutes,
  afterReset: forgetCounters,
  afterRows: (db, tenant, written) => {
    if (!written.reset) advanceCounters(db, [tenant])
  },
  // Graph over HTTP, and IMAP and SMTP over the same mailboxes, as Exchange
  // Online serves all three.
  arms: {
    ports: { imap: 0, smtp: 0 },
    start: (runtime, ports) =>
      startMailArms(outlookBackend(runtime), ports.imap ?? 0, ports.smtp ?? 0, 'OUTLOOK'),
  },
}
