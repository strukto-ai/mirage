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

import { MountMode, RAMVFS, Workspace } from '@struktoai/mirage-core'
import { AST_GREP } from '@struktoai/mirage-core/clis/ast_grep'

const section = (i: number): string =>
  `# Section ${i}\n\nSome *text* with a [link](http://x/${i}) and \`code\`.\n\n- item one\n- item **two**\n\n> quote ${i}\n\n`

const WORKLOADS: Record<string, { setup: string; line: string; runs: number }> = {
  'echo hi | wc -l': { setup: 'true', line: 'echo hi | wc -l', runs: 15 },
  'ast-grep on Markdown': {
    setup: `cat > /doc.md <<'EOF'\n${Array.from({ length: 400 }, (_, i) => section(i)).join('')}EOF`,
    line: "ast-grep outline /doc.md > /dev/null && ast-grep run -l md -p '# $T' /doc.md > /dev/null",
    runs: 20,
  },
}

const name = process.argv[2] ?? ''
const workload = WORKLOADS[name]
if (workload === undefined) throw new Error(`unknown workload ${name}`)
const ws = new Workspace({ '/': [new RAMVFS(), MountMode.WRITE] })
ws.registerCli('ast-grep', AST_GREP)
await ws.shell(workload.setup)
let base = 0
for (let i = 1; i <= workload.runs; i++) {
  const io = await ws.shell(workload.line)
  if (io.exitCode !== 0) throw new Error(`${name}: run ${i} exited ${io.exitCode}`)
  globalThis.gc?.()
  if (i === 1) base = process.memoryUsage.rss()
}
await ws.close()
console.log(`rss ${JSON.stringify({ base, peak: process.resourceUsage().maxRSS * 1024 })}`)
