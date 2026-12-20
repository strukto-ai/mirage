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

import { afterEach, describe, expect, it } from 'vitest'
import {
  bearerConfig,
  type FakeMCP,
  servedMcp,
  TOOLS,
} from '../../../../tests/fixtures/mcp_server.ts'
import { MCPAccessor } from '../../../accessor/mcp.ts'
import { FileType, PathSpec } from '../../../types.ts'
import { parseConfigWithSchema } from '../../../vfs/secrets.ts'
import { MCPConfig } from '../config.ts'
import { stat } from './stat.ts'

const opened: { accessor: MCPAccessor; fake: FakeMCP }[] = []

afterEach(async () => {
  for (const { accessor, fake } of opened.splice(0)) {
    await accessor.close()
    await fake.close()
  }
})

describe('stat', () => {
  it("takes a view's root as a directory, and refuses a missing path", async () => {
    const fake = await servedMcp(TOOLS, false, true)
    const accessor = new MCPAccessor(parseConfigWithSchema(MCPConfig, bearerConfig(fake)))
    opened.push({ accessor, fake })
    const root = await stat(accessor, PathSpec.fromStrPath('/'), undefined, ['skills'])
    const skill = await stat(accessor, PathSpec.fromStrPath('/triage'), undefined, ['skills'])
    expect([root.type, skill.type]).toEqual([FileType.DIRECTORY, FileType.DIRECTORY])
    await expect(
      stat(accessor, PathSpec.fromStrPath('/nope'), undefined, ['skills']),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
