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

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { bearerConfig, type FakeMCP, servedMcp } from '../../../../tests/fixtures/mcp_server.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { CommandSpec } from '../../spec/types.ts'
import { CLI, CLIHandler, type CLIInit } from '../types.ts'
import { mcpCli } from './index.ts'

const opened: { ws: Workspace; fake: FakeMCP }[] = []

async function flat(): Promise<{ ws: Workspace; config: Record<string, unknown> }> {
  const fake = await servedMcp()
  const config = bearerConfig(fake)
  const ws = new Workspace({ '/data': new RAMVFS() })
  const tree: CLIInit = await mcpCli(config)
  ws.registerCli('fx', new CLI({ ...tree, flat: true }), config)
  opened.push({ ws, fake })
  return { ws, config }
}

afterEach(async () => {
  for (const { ws, fake } of opened.splice(0)) {
    await ws.close()
    await fake.close()
  }
})

describe('a flat MCP CLI', () => {
  it('makes each tool a command and the CLI name none', async () => {
    const { ws } = await flat()
    const listed = await ws.shell('list-items')
    const found = await ws.shell('command -v list-items')
    const under = await ws.shell('fx list-items')
    expect([listed.exitCode, listed.stdoutText]).toEqual([0, 'apple\nbanana\n'])
    expect(found.exitCode).toBe(0)
    expect(under.exitCode).toBe(127)
  })

  it('shows the command, its description and schema in --help', async () => {
    const { ws } = await flat()
    const result = await ws.shell('add-item --help')
    expect(result.exitCode).toBe(0)
    expect(result.stdoutText.startsWith('usage: add-item ')).toBe(true)
    expect(result.stdoutText).toContain('Add an item.')
    expect(result.stdoutText).toContain('JSON arguments (schema):')
    expect(result.stdoutText.replace(/\s/g, '')).toContain('"required":["name"]')
  })

  it('lists each command with its description in SKILL.md', async () => {
    const { ws } = await flat()
    const skill = await ws.skillMd()
    expect(skill).toContain('list-items')
    expect(skill).toContain('List the items.')
    expect(skill).not.toContain('Every item, oldest first.')
    expect(skill).not.toContain('fx ')
  })

  it("names each command in SKILL.md beside another CLI's entries", async () => {
    const { ws } = await flat()
    ws.registerCli(
      'solo',
      new CLI({
        spec: new CommandSpec({ name: 'solo' }),
        handlers: { '': new CLIHandler({ fn: () => null }) },
      }),
    )
    const skill = await ws.skillMd()
    expect(skill).toContain(
      '# Commands\n\nadd-item · echo-args · fail-always · list-items · wait-forever · solo\n\n',
    )
    expect(skill).toContain('## Commands\n\n```text\ncommands:\n')
    expect(skill).toContain('## solo\nsolo')
  })

  it('keeps the commands flat in a copy', async () => {
    const { ws } = await flat()
    const copied = await ws.copy()
    try {
      expect((await copied.shell('list-items')).stdoutText).toBe('apple\nbanana\n')
    } finally {
      await copied.close()
    }
  })

  it('keeps the commands flat through a snapshot and load', async () => {
    const { ws, config } = await flat()
    const dir = mkdtempSync(join(tmpdir(), 'flat-'))
    try {
      const path = join(dir, 'ws.tar')
      await ws.snapshot(path)
      const loaded = await Workspace.load(path, {}, {}, { fx: config })
      try {
        expect((await loaded.shell('list-items')).stdoutText).toBe('apple\nbanana\n')
        expect((await loaded.shell('fx list-items')).exitCode).toBe(127)
      } finally {
        await loaded.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
