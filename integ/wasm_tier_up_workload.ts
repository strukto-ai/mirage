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

import { existsSync, readFileSync, writeFileSync } from 'node:fs'

import { MountMode, RAMVFS, Workspace } from '@struktoai/mirage-core'
import { AST_GREP } from '@struktoai/mirage-core/clis/ast_grep'

const section = (i: number): string =>
  `# Section ${i}\n\nSome *text* with a [link](http://x/${i}) and \`code\`.\n\n- item one\n- item **two**\n\n> quote ${i}\n\n`

const DOC = Array.from({ length: 400 }, (_, i) => section(i)).join('')

const WORKLOADS: Record<string, { setup: string; line: string; runs: number }> = {
  'echo hi | wc -l': { setup: 'true', line: 'echo hi | wc -l', runs: 15 },
  'ast-grep on Markdown': {
    setup: `cat > /doc.md <<'EOF'\n${DOC}EOF`,
    line: "ast-grep outline /doc.md > /dev/null && ast-grep run -l md -p '# $T' /doc.md > /dev/null",
    runs: 20,
  },
}

const name = process.argv[2] ?? ''
const workload = WORKLOADS[name]
if (workload === undefined) throw new Error(`unknown workload ${name}`)
const ws = new Workspace({ '/': [new RAMVFS(), MountMode.WRITE] })
ws.registerCli('ast-grep', AST_GREP)
const run = async (line: string): Promise<void> => {
  const io = await ws.shell(line)
  if (io.exitCode !== 0) throw new Error(`${name}: ${line} exited ${io.exitCode}`)
  globalThis.gc?.()
}
await run(workload.setup)
// The baseline comes before the first run, where a hot lexer already tiers up; on Linux a write of
// 5 to clear_refs resets the peak-RSS mark, so the peak covers the runs alone.
const HWM = '/proc/self/clear_refs'
const base = process.memoryUsage.rss()
if (existsSync(HWM)) writeFileSync(HWM, '5')
for (let i = 0; i < workload.runs; i++) await run(workload.line)
const peak = existsSync(HWM)
  ? Number(/^VmHWM:\s+(\d+) kB$/m.exec(readFileSync('/proc/self/status', 'utf8'))?.[1]) * 1024
  : process.resourceUsage().maxRSS * 1024
await ws.close()
console.log(`rss ${JSON.stringify({ base, peak })}`)
