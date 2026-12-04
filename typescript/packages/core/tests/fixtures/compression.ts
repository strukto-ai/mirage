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

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { MountMode } from '../../src/types.ts'
import { RAMVFS } from '../../src/vfs/ram/ram.ts'
import { Workspace } from '../../src/workspace/workspace/workspace.ts'

interface CaseGroup {
  name: string
  cases: [line: string, stdout: string, stderr: string, code: number][]
}

export function compressionCases(command: string): void {
  const file = new URL(`../../../../../integ/fixtures/commands/${command}.json`, import.meta.url)
  const groups = JSON.parse(readFileSync(file, 'utf8')) as CaseGroup[]
  for (const group of groups) {
    describe(group.name, () => {
      it.each(group.cases)('%s', async (line, stdout, stderr, code) => {
        const workspace = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
        try {
          const result = await workspace.shell(line)
          expect([result.stdoutText, result.stderrText, result.exitCode]).toEqual([
            stdout,
            stderr,
            code,
          ])
        } finally {
          await workspace.close()
        }
      })
    })
  }
}
