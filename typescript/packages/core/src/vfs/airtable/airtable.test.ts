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

import { backendCommands } from '../../workspace/mount/backends.ts'
import { GENERIC_COMMANDS } from '../../commands/builtin/generic_bind/factory.ts'
import { Command } from '../../commands/config.ts'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { serve } from '../../../tests/fixtures/simworld_server.ts'
import { AirtableAccount, TOKEN } from '../../../tests/fixtures/airtable_account.ts'
import { VFSName } from '../../types.ts'
import { Workspace } from '../../workspace/workspace/workspace.ts'
import { AirtableVFS, VFS_MD } from './airtable.ts'

let origin = ''
let account: AirtableAccount

beforeAll(async () => {
  origin = await serve('airtable')
})

beforeEach(async () => {
  account = new AirtableAccount(origin)
  await account.reset()
  await account.run.recordRequests()
})

afterEach(async () => {
  await account.run.close()
})

const TABLE = '/at/bases/Product_Roadmap__appRoadmapBase001/Features__tblFeatures000001'
const DEC = new TextDecoder()

function vfs(overrides: { maxReadRecords?: number } = {}): AirtableVFS {
  return new AirtableVFS(account.config(overrides))
}

describe('AirtableVFS', () => {
  it('never serves reads from the file cache', () => {
    const mount = vfs()
    expect(mount.name).toBe(VFSName.AIRTABLE)
    expect(mount.cachesReads).toBe(false)
    expect(mount.sizesAlwaysKnown).toBe(false)
    expect(mount.supportsSnapshot).toBe(false)
  })

  it('exposes a read-only file surface', () => {
    const names = new Set(
      [...GENERIC_COMMANDS, ...backendCommands(vfs()), ...vfs().commands()].flatMap((c) =>
        c instanceof Command ? [c.name] : [],
      ),
    )
    for (const name of ['cat', 'ls', 'find', 'grep', 'head', 'jq', 'wc']) {
      expect(names.has(name)).toBe(true)
    }
    expect(vfs().supports('write')).toBe(false)
  })

  it('redacts the token from its state', () => {
    const state = vfs().getState()
    expect(state.type).toBe('airtable')
    expect(JSON.stringify(state)).not.toContain(TOKEN)
  })

  it('browses bases, tables and records through a workspace', async () => {
    const ws = new Workspace({ '/at/': vfs({ maxReadRecords: 5 }) }, {})
    try {
      const tree = await ws.shell('tree /at/bases/Product_Roadmap__appRoadmapBase001')
      expect(DEC.decode(tree.stdout)).toContain('records.jsonl')
      const names = await ws.shell(`head -n 3 ${TABLE}/records.jsonl | jq -r .fields.Name`)
      expect(DEC.decode(names.stdout).split('\n').slice(0, 3)).toEqual([
        'Feature 1',
        'Feature 2',
        'Feature 3',
      ])
      const done = await ws.shell(`wc -l < ${TABLE}/views/Done_shipped__viwDone0000000001.jsonl`)
      expect(DEC.decode(done.stdout).trim()).toBe('4')
      const refused = await ws.shell(`cat ${TABLE}/records.jsonl`)
      expect(refused.exitCode).toBe(1)
      expect(DEC.decode(refused.stderr)).toBe(`cat: ${TABLE}/records.jsonl: File too large\n`)
    } finally {
      await ws.close()
    }
  })

  it('pushes the head line count into maxRecords', async () => {
    const ws = new Workspace({ '/at/': vfs({ maxReadRecords: 5 }) })
    try {
      const result = await ws.shell(`head -n 2 ${TABLE}/records.jsonl`)
      expect(result.exitCode).toBe(0)
      expect(
        DEC.decode(result.stdout)
          .split('\n')
          .filter((l) => l !== ''),
      ).toHaveLength(2)
      const past = await ws.shell(`head -n 6 ${TABLE}/records.jsonl`)
      expect(past.exitCode).toBe(1)
      expect(DEC.decode(past.stderr)).toBe(
        `head: error reading '${TABLE}/records.jsonl': File too large\n`,
      )
    } finally {
      await ws.close()
    }
    const calls = await account.recordQueries()
    expect(calls.map((c) => c.maxRecords)).toEqual(['2', '6', '6'])
    expect(calls[2]?.offset).toBeDefined()
  })
})

describe('VFS_MD', () => {
  it('maps every file and the record shape', () => {
    const rendered = VFS_MD.replace(/\{prefix\}/g, '/airtable')
    for (const name of ['base.json', 'table.json', 'records.jsonl', 'views/']) {
      expect(rendered).toContain(name)
    }
    expect(rendered).toContain('`created_time` and `fields`')
    expect(rendered).toContain('max_read_records')
    expect(rendered).toContain('head -n N')
    expect(rendered).not.toMatch(/[{}]/)
  })
})

describe('VFS_MD and the CLI', () => {
  it('points at the CLI for what a file cannot do', () => {
    const rendered = (new AirtableVFS({ token: 'k' }).cliMd.airtable ?? '').replaceAll(
      '{cli}',
      'airtable',
    )
    expect(rendered).toContain('`airtable record list --formula` or `--view`')
    expect(rendered).toContain('airtable record get')
    expect(rendered).toContain('airtable comment list')
  })
})
