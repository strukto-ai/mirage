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

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Outcome, type AskHandler, type Decision } from '@struktoai/mirage-node'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildWorkspaceFromConfig, resolveWorkspaceConfig } from './workspace_config.ts'

const tempDirs: string[] = []

function mkTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mirage-workspace-config-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('resolveWorkspaceConfig', () => {
  it('uses an explicit config path', () => {
    const dir = mkTempDir()
    const path = join(dir, 'custom.yaml')
    writeFileSync(path, 'mounts: {}\n')

    expect(resolveWorkspaceConfig('custom.yaml', { cwd: dir, env: {} })).toBe(path)
  })

  it('resolves a named environment variable', () => {
    const dir = mkTempDir()
    const path = join(dir, 'custom.yaml')
    writeFileSync(path, 'mounts: {}\n')

    expect(
      resolveWorkspaceConfig(undefined, {
        cwd: dir,
        env: { MIRAGE_OPENCODE_CONFIG: path },
        envNames: ['MIRAGE_OPENCODE_CONFIG'],
      }),
    ).toBe(path)
  })

  it('searches parent directories for standard config names', () => {
    const dir = mkTempDir()
    const child = join(dir, 'src', 'nested')
    mkdirSync(child, { recursive: true })
    const path = join(dir, 'mirage.yaml')
    writeFileSync(path, 'mounts: {}\n')

    expect(resolveWorkspaceConfig(undefined, { cwd: child, env: {} })).toBe(path)
  })
})

describe('buildWorkspaceFromConfig', () => {
  it('builds a workspace from YAML', async () => {
    const dir = mkTempDir()
    const path = join(dir, 'workspace.yaml')
    writeFileSync(path, 'mounts:\n  /:\n    vfs: ram\n')

    const workspace = await buildWorkspaceFromConfig(path)
    await workspace.vfs.write('/hello.txt', 'hello')

    expect(new TextDecoder().decode(await workspace.vfs.read('/hello.txt'))).toBe('hello')
    await workspace.close()

    // 30s, not vitest's 5s default: `buildWorkspaceFromConfig` loads the
    // mirage-node barrel through `await import()`, so that ~4.5s of module
    // load is charged to this test body instead of the file's import phase.
  }, 30_000)

  it('binds only the accounts supplied by each host', async () => {
    const path = join(mkTempDir(), 'workspace.yaml')
    writeFileSync(
      path,
      `mounts:
  /bases:
    vfs: airtable
    connection: work
    config: {base_ids: [appExample]}
tools:
  airtable:
    source: {cli: airtable}
    connection: work
    interfaces: {cli: true, mcp: true, code_mode: true}
`,
    )
    const { loadWorkspaceConfigFile } = await import('@struktoai/mirage-node')
    const config = loadWorkspaceConfigFile(path)
    for (const token of ['first-host', 'second-host']) {
      const connections = { work: { type: 'airtable', fields: { token } } }
      const ws = await buildWorkspaceFromConfig(config, { connections })
      try {
        const mount = ws.mount('/bases').vfs
        const tool = ws.clis().get('airtable')?.config
        expect(mount).toHaveProperty('config.token', token)
        expect(tool).toHaveProperty('token', token)
        expect(mount).toHaveProperty('config.baseIds', ['appExample'])
        expect(tool).not.toHaveProperty('baseIds', ['appExample'])
      } finally {
        await ws.close()
      }
    }
    await expect(buildWorkspaceFromConfig(config)).rejects.toThrow(/unknown connection/)
  }, 30_000)

  it.each(['${MIRAGE_TEST_TOKEN}', '{from: env, key: MIRAGE_TEST_TOKEN}'])(
    'reuses a local connection for inferred mounts and tools with %s',
    async (credential) => {
      const path = join(mkTempDir(), 'workspace.yaml')
      const token = 'local-credential'
      writeFileSync(
        path,
        `connections:
  work:
    type: airtable
    token: ${credential}
mounts:
  /bases:
    connection: work
    config: {base_ids: [appExample]}
tools:
  airtable:
    source: {cli: airtable}
    connection: work
`,
      )
      vi.stubEnv('MIRAGE_TEST_TOKEN', token)
      try {
        const connections = { work: { type: 'airtable', fields: { token: 'other' } } }
        await expect(buildWorkspaceFromConfig(path, { connections })).rejects.toThrow(
          'both in config and by the host',
        )
        const ws = await buildWorkspaceFromConfig(path)
        try {
          vi.stubEnv('MIRAGE_TEST_TOKEN', 'changed')
          expect(ws.mount('/bases').vfs).toHaveProperty('config.token', token)
          expect(ws.clis().get('airtable')?.config).toHaveProperty('token', token)
          await ws.removeTool('airtable')
          await ws.addTools({ 'new-airtable': { source: { cli: 'airtable' }, connection: 'work' } })
          expect(ws.clis().get('new-airtable')?.config).toHaveProperty('token', token)
        } finally {
          await ws.close()
        }
      } finally {
        vi.unstubAllEnvs()
      }
    },
    30_000,
  )

  it('answers the YAML rules through an ask handler', async () => {
    const dir = mkTempDir()
    const path = join(dir, 'workspace.yaml')
    writeFileSync(
      path,
      'mounts:\n  /:\n    vfs: ram\n    mode: WRITE\n' +
        'profiles:\n  default:\n    commands:\n      rm:\n' +
        '        decision: ask\n        reason: sign-off\n',
    )
    const seen: Decision[] = []
    const onAsk: AskHandler = (record) => {
      seen.push(record)
      return Promise.resolve({ ...record, outcome: Outcome.ALLOW })
    }

    const workspace = await buildWorkspaceFromConfig(path, { onAsk })
    try {
      await workspace.vfs.write('/a.txt', 'hi')
      expect((await workspace.shell('rm /a.txt')).exitCode).toBe(0)
      expect(seen.map((record) => [record.command, record.reason])).toEqual([['rm', 'sign-off']])
    } finally {
      await workspace.close()
    }
  }, 30_000)
})
