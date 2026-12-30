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

import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const execFileAsync = promisify(execFile)
const NODE_PKG_DIR = fileURLToPath(new URL('../..', import.meta.url))
const CORE_CHUNKS_DIR = fileURLToPath(new URL('../../../core/dist-node/_chunks', import.meta.url))
const NODE_ENTRY = '@struktoai/mirage-node'
const NODE_WS = '@struktoai/mirage-node/workspace'
const CORE_RAM = '@struktoai/mirage-core/vfs/ram/ram'
const CORE_GIT = '@struktoai/mirage-core/clis/git'
const CORE_GH = '@struktoai/mirage-core/clis/gh'

const ALLOWED_CLI_NON_INDEX = [
  'ast_grep/config.js',
  'ast_grep/engine.js',
  'gh/admin.js',
  'gh/args.js',
  'gh/constants.js',
  'gh/search.js',
  'git/constants.js',
  'git/errors.js',
  'git/util.js',
  'gws/api.js',
  'gws/download.js',
  'gws/format.js',
  'gws/methods.js',
  'ntn/failure.js',
  'ntn/util.js',
  'tvly/failure.js',
  'tvly/options.js',
  'tvly/output.js',
  'tvly/render.js',
  'tvly/search.js',
]

async function probe(script: string): Promise<Record<string, unknown>> {
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: NODE_PKG_DIR,
    timeout: 60_000,
  })
  return JSON.parse(stdout.trim()) as Record<string, unknown>
}

const INSPECTOR_SETUP = `
  import { Session } from 'node:inspector/promises'
  const session = new Session()
  session.connect()
  const urls = new Set()
  session.on('Debugger.scriptParsed', ({ params }) => {
    if (params.url.startsWith('file://')) urls.add(params.url)
  })
  await session.post('Debugger.enable')
  const matches = (needle) => [...urls].filter((url) => url.includes(needle))
`

it('keeps built-in CLI implementations and optional transports out of RAM echo ok', async () => {
  const report = await probe(`
    ${INSPECTOR_SETUP}
    const root = await import(${JSON.stringify(NODE_ENTRY)})
    const wsSub = await import(${JSON.stringify(NODE_WS)})
    const ramSub = await import(${JSON.stringify(CORE_RAM)})
    const gitSub = await import(${JSON.stringify(CORE_GIT)})
    const ghSub = await import(${JSON.stringify(CORE_GH)})
    const ws = new root.Workspace({ '/work': [new root.RAMVFS(), root.MountMode.WRITE] })
    const res = await ws.shell('echo ok')
    ws.registerCli('git', root.GIT)
    const help = await ws.shell('git --help')
    const guarded = Object.values(root.NTN.handlers).every(
      (handler) => handler.fn?.[Symbol.for('ntn.guarded')] === true,
    )
    const gwsWriteIf = root.GWS.handlers['drive files get']?.writes([
      { name: '--params', values: ['{"alt":"media"}'] },
    ])
    await ws.close()
    const cliNonIndex = [...urls]
      .filter((url) => url.includes('/commands/cli/builtin/') && !url.endsWith('/index.js'))
      .map((url) => url.split('/commands/cli/builtin/')[1])
      .sort()
    console.log(JSON.stringify({
      exitCode: res.exitCode,
      stdout: new TextDecoder().decode(res.stdout),
      helpExit: help.exitCode,
      identity: {
        workspace: root.Workspace === wsSub.Workspace,
        ram: root.RAMVFS === ramSub.RAMVFS,
        git: root.GIT === gitSub.GIT,
        gh: root.GH === ghSub.GH,
      },
      guarded,
      gwsWriteIf,
      isomorphicGit: matches('isomorphic-git').length,
      pako: matches('/pako/').length,
      buffer: matches('/node_modules/buffer/').length + matches('/buffer@').length,
      octokit: matches('@octokit').length,
      ntnPagesGet: matches('ntn/pages/get.js').length,
      cliNonIndex,
    }))
    process.exit(0)
  `)
  expect(report.exitCode).toBe(0)
  expect(report.stdout).toBe('ok\n')
  expect(report.helpExit).toBe(0)
  expect(report.identity).toEqual({ workspace: true, ram: true, git: true, gh: true })
  expect(report.guarded).toBe(true)
  expect(report.gwsWriteIf).toBe(true)
  expect(report.isomorphicGit).toBe(0)
  expect(report.pako).toBe(0)
  expect(report.buffer).toBe(0)
  expect(report.octokit).toBe(0)
  expect(report.ntnPagesGet).toBe(0)
  // Under bundled core/dist-node, allowed eager helpers live in _chunks/eager*.js,
  // so check both separately parsed URLs and every bundled chunk source map against ALLOWED_CLI_NON_INDEX.
  const cliNonIndex = new Set(report.cliNonIndex as string[])
  if (existsSync(CORE_CHUNKS_DIR)) {
    for (const file of readdirSync(CORE_CHUNKS_DIR)) {
      if (!file.endsWith('.js.map')) continue
      const map = JSON.parse(readFileSync(join(CORE_CHUNKS_DIR, file), 'utf8')) as {
        sources: string[]
      }
      for (const src of map.sources) {
        const marker = '/commands/cli/builtin/'
        const idx = src.indexOf(marker)
        if (idx === -1) continue
        const rel = src.slice(idx + marker.length).replace(/\.ts$/, '.js')
        if (!rel.endsWith('/index.js')) cliNonIndex.add(rel)
      }
    }
  }
  expect([...cliNonIndex].sort()).toEqual(ALLOWED_CLI_NON_INDEX)
}, 60_000)

it('does not load isomorphic-git when pre_command denies git init, and loads it when allowed', async () => {
  const denied = await probe(`
    ${INSPECTOR_SETUP}
    const { Workspace, RAMVFS, MountMode, GIT } = await import(${JSON.stringify(NODE_ENTRY)})
    const ws = new Workspace(
      { '/work': [new RAMVFS(), MountMode.WRITE] },
      {
        policies: [{
          preCommand: (ctx) => (ctx.command === 'git' ? { kind: 'deny', reason: 'blocked' } : null),
        }],
      },
    )
    ws.registerCli('git', GIT)
    const res = await ws.shell('git init /work/repo')
    await ws.close()
    console.log(JSON.stringify({
      exitCode: res.exitCode,
      stderr: new TextDecoder().decode(res.stderr),
      isomorphicGit: matches('isomorphic-git').length,
    }))
    process.exit(0)
  `)
  expect(denied.exitCode).not.toBe(0)
  expect(denied.stderr).toContain('Permission denied')
  expect(denied.isomorphicGit).toBe(0)

  const allowed = await probe(`
    ${INSPECTOR_SETUP}
    const { Workspace, RAMVFS, MountMode, GIT } = await import(${JSON.stringify(NODE_ENTRY)})
    const ws = new Workspace({ '/work': [new RAMVFS(), MountMode.WRITE] })
    ws.registerCli('git', GIT)
    const init = await ws.shell('git init /work/repo')
    const status = await ws.shell('git -C /work/repo status')
    await ws.close()
    console.log(JSON.stringify({
      initExit: init.exitCode,
      statusExit: status.exitCode,
      isomorphicGit: matches('isomorphic-git').length,
    }))
    process.exit(0)
  `)
  expect(allowed.initExit).toBe(0)
  expect(allowed.statusExit).toBe(0)
  expect(allowed.isomorphicGit).toBeGreaterThan(0)
}, 60_000)
