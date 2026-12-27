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

import { type Auth, CLITool, SlackVFS, Workspace } from '@struktoai/mirage-node'

// Register two accounts offline. The demo values never leave the process.
const reader: Auth = { type: 'token', token: 'demo-read-token' }
const app: Auth = {
  type: 'github_app',
  app_id: 123456,
  installation_id: 7890123,
  private_key: 'demo-only',
}
const ws = new Workspace({ '/slack': new SlackVFS({ auth: reader }) })
try {
  await ws.addTools({ gh: new CLITool('gh', { auth: app }) })
  console.log(ws.mount('/slack').prefix)
  for (const tool of await ws.tools.list()) console.log(tool.name)
} finally {
  await ws.close()
}
