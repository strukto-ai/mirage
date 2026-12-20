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
import { PathSpec } from '../../../types.ts'
import { parseConfigWithSchema } from '../../../vfs/secrets.ts'
import { MCPConfig } from '../config.ts'
import { read } from './read.ts'

const opened: { accessor: MCPAccessor; fake: FakeMCP }[] = []

afterEach(async () => {
  for (const { accessor, fake } of opened.splice(0)) {
    await accessor.close()
    await fake.close()
  }
})

async function accessor(): Promise<MCPAccessor> {
  const fake = await servedMcp(TOOLS, true)
  const made = new MCPAccessor(parseConfigWithSchema(MCPConfig, bearerConfig(fake)))
  opened.push({ accessor: made, fake })
  return made
}

describe('read', () => {
  it('reads the resource the URI of its path names', async () => {
    const got = await read(
      await accessor(),
      PathSpec.fromStrPath('/resources/items/catalog/apple.txt'),
    )
    expect(new TextDecoder().decode(got)).toBe('apple!\n')
  })

  it('lets through a failure the server never answered, not as a missing file', async () => {
    const fake = await servedMcp(TOOLS, true)
    const made = new MCPAccessor(parseConfigWithSchema(MCPConfig, bearerConfig(fake)))
    await fake.close()
    const error = await read(made, PathSpec.fromStrPath('/resources/items/catalog/apple.txt')).then(
      () => null,
      (caught: unknown) => caught as { code?: string },
    )
    await made.close()
    expect(error).not.toBeNull()
    expect(error?.code).not.toBe('ENOENT')
  })

  it.each([
    ['/resources', 'EISDIR'],
    ['/resources/items/catalog/%61pple.txt', 'ENOENT'],
    ['/resources/items/nope.txt', 'ENOENT'],
  ])('refuses %s with %s', async (path, code) => {
    await expect(read(await accessor(), PathSpec.fromStrPath(path))).rejects.toMatchObject({ code })
  })
})
