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

import { fileURLToPath } from 'node:url'
import { type Auth, GitHubVFS, CLITool, Workspace } from '@struktoai/mirage-node'
import dotenv from 'dotenv'

dotenv.config({ path: fileURLToPath(new URL('../../../../.env.development', import.meta.url)) })

const token = process.env.GITHUB_TOKEN
if (!token) throw new Error('Set GITHUB_TOKEN')
const auth: Auth = { type: 'token', token }
const repo = new GitHubVFS({ owner: 'strukto-ai', repo: 'mirage', ref: 'main', auth })
const ws = new Workspace({ '/github': repo })
try {
  const gh = new CLITool('gh', { auth, config: { repo: 'strukto-ai/mirage' } })
  await ws.addTools({ gh })
  for (const command of [
    'ls /github',
    'head -n 5 /github/python/pyproject.toml',
    "grep 'VFS' /github/python/mirage/vfs/base.py",
    'gh repo view --json nameWithOwner,defaultBranchRef,url',
  ]) {
    const result = await ws.shell(command)
    if (result.exitCode) throw new Error(result.stderrText)
    console.log(result.stdoutText)
  }
} finally {
  await ws.close()
}
