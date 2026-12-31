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
  LOGO,
  servedMcp,
  TOOLS,
} from '../../../tests/fixtures/mcp_server.ts'
import { MCPMountConfig } from '../../core/mcp/config.ts'
import { decodeBase64 } from '../../stdlib/base64.ts'
import { parseConfigWithSchema } from '../secrets.ts'
import { Workspace } from '../../workspace/workspace/workspace.ts'
import { MCPVFS } from './mcp.ts'

const opened: { ws: Workspace; fake: FakeMCP }[] = []

afterEach(async () => {
  for (const { ws, fake } of opened.splice(0)) {
    await ws.close()
    await fake.close()
  }
})

async function run(line: string): Promise<[number, Uint8Array, string]> {
  const fake = await servedMcp(TOOLS, true)
  const ws = new Workspace({
    '/m': new MCPVFS(parseConfigWithSchema(MCPMountConfig, bearerConfig(fake))),
  })
  opened.push({ ws, fake })
  const result = await ws.shell(line)
  return [result.exitCode, result.stdout, result.stderrText]
}

async function skills(view: string, line: string): Promise<[number, Uint8Array, string]> {
  const fake = await servedMcp(TOOLS, false, true)
  const config = parseConfigWithSchema(MCPMountConfig, { ...bearerConfig(fake), view })
  const ws = new Workspace({ '/m': new MCPVFS(config) })
  opened.push({ ws, fake })
  const result = await ws.shell(line)
  return [result.exitCode, result.stdout, result.stderrText]
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value)

describe('an MCP mount', () => {
  it.each([
    ['ls /m', 'resources\n'],
    ['ls /m/resources/items', 'catalog\nlogo.png\n'],
    ['find /m -type f', '/m/resources/items/catalog/apple.txt\n/m/resources/items/logo.png\n'],
    ['cat /m/resources/items/catalog/apple.txt', 'apple!\n'],
    ["stat -c '%s %F' /m/resources/items/catalog/apple.txt", '6 regular file\n'],
    ['grep -rl apple /m', '/m/resources/items/catalog/apple.txt\n'],
  ])('reads resources as files: %s', async (line, out) => {
    expect(await run(line)).toEqual([0, text(out), ''])
  })

  it('reads a blob as its bytes', async () => {
    expect(await run('cat /m/resources/items/logo.png')).toEqual([0, decodeBase64(LOGO), ''])
  })

  it.each([
    [
      'cat /m/resources/items/nope.txt',
      1,
      'cat: /m/resources/items/nope.txt: No such file or directory\n',
    ],
    [
      'ls /m/resources/nope',
      2,
      "ls: cannot access '/m/resources/nope': No such file or directory\n",
    ],
    ['cat /m/resources', 1, 'cat: /m/resources: Is a directory\n'],
    [
      'ls /m/resources/items/logo.png/x',
      2,
      "ls: cannot access '/m/resources/items/logo.png/x': Not a directory\n",
    ],
  ])('refuses %s', async (line, code, err) => {
    expect(await run(line)).toEqual([code, new Uint8Array(), err])
  })

  it.each([
    ['all', 'ls /m', 'resources\nskills\n'],
    ['all', 'ls /m/skills', 'acme\ntriage\n'],
    ['all', 'cat /m/skills/triage/notes/labels.md', 'bug\n'],
    ['skills', 'ls /m', 'acme\ntriage\n'],
    [
      'skills',
      'find /m -type f',
      '/m/acme/billing/refunds/SKILL.md\n/m/triage/SKILL.md\n/m/triage/notes/labels.md\n',
    ],
    ['skills', 'cat /m/acme/billing/refunds/SKILL.md', '# refunds\n'],
    ['skills', "stat -c '%s %F' /m/triage/SKILL.md", '9 regular file\n'],
  ])('reads the skills the extension lists, view %s: %s', async (view, line, out) => {
    expect(await skills(view, line)).toEqual([0, text(out), ''])
  })

  it.each([
    ['cat /m', 1, 'cat: /m: Is a directory\n'],
    ['cat /m/triage', 1, 'cat: /m/triage: Is a directory\n'],
    ['ls /m/resources', 2, "ls: cannot access '/m/resources': No such file or directory\n"],
  ])('holds only skills in the skills view: %s', async (line, code, err) => {
    expect(await skills('skills', line)).toEqual([code, new Uint8Array(), err])
  })

  it('describes its own layout in the skills view', () => {
    const vfs = new MCPVFS(
      parseConfigWithSchema(MCPMountConfig, { url: 'http://127.0.0.1:1/mcp', view: 'skills' }),
    )
    expect(vfs.vfsMd).not.toContain('resources/')
    expect(vfs.vfsMd).toContain('<skill>/SKILL.md')
  })

  it('refuses another view', () => {
    expect(() =>
      parseConfigWithSchema(MCPMountConfig, { url: 'http://127.0.0.1:1/mcp', view: 'tools' }),
    ).toThrow(/view/)
  })

  it('refuses auth and oauth together, as a server config does', () => {
    expect(() =>
      parseConfigWithSchema(MCPMountConfig, {
        url: 'http://127.0.0.1:1/mcp',
        auth: { type: 'bearer', token: 't' },
        oauth: { client_id: 'c', client_secret: 's' },
      }),
    ).toThrow(/set auth or oauth, not both/)
  })

  it('redacts the token from its state', async () => {
    const fake = await servedMcp(TOOLS, true)
    const vfs = new MCPVFS(parseConfigWithSchema(MCPMountConfig, bearerConfig(fake)))
    const state = await vfs.getState()
    await vfs.close()
    await fake.close()
    expect(JSON.stringify(state)).not.toContain('fixture-token')
  })
})
