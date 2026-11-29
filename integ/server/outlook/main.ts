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

import {
  announceFor,
  checkArgv,
  emit,
  parseFixture,
  parseFixtureRoot,
  parseFlagPort,
  parsePort,
  start,
} from '../kit/typescript/index.ts'
import { startMailArms } from '../mail/arms.ts'
import { IMAP_FLAG, SMTP_FLAG } from '../mail/config.ts'
import { outlookFake } from './fake.ts'
import { outlookBackend } from './imap.ts'

// Graph over HTTP, and IMAP and SMTP over the same mailboxes, as Exchange
// Online serves all three. The line-protocol ports default to ephemeral ones,
// so two fakes started side by side never collide; a harness pins them with
// --imap-port and --smtp-port. The HTTP endpoint is the first line announced,
// the one the runners parse and /reset lives at.
const argv = process.argv.slice(2)
checkArgv(argv, [IMAP_FLAG, SMTP_FLAG])

const http = await start(
  outlookFake,
  parsePort(argv, outlookFake.config.defaultPort),
  parseFixture(argv),
  parseFixtureRoot(argv),
)
const arms = await startMailArms(
  outlookBackend(http.runtime),
  parseFlagPort(IMAP_FLAG, argv),
  parseFlagPort(SMTP_FLAG, argv),
  'OUTLOOK',
)
emit(announceFor('outlook', http.port))
for (const a of arms.announces) emit(a)

const bye = (): void => {
  void Promise.all([arms.close(), http.close()]).then(() => {
    process.exit(0)
  })
}
process.on('SIGINT', bye)
process.on('SIGTERM', bye)
