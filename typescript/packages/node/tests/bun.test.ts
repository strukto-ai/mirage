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

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const NODE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BUILT = existsSync(resolve(NODE_ROOT, 'dist/index.js'))
// The Bun to run, as CI names it; OpenCode runs its plugins on one.
const BUN = process.env.MIRAGE_BUN ?? ''

// What a workspace answers on the runtime that runs this, one line each, the
// same on every runtime: no port, path or runtime's own wording in it.
const LINES = `
  import { mkdtempSync, rmSync } from 'node:fs'
  import { createServer } from 'node:http'
  import { tmpdir } from 'node:os'
  import { join } from 'node:path'
  import {
    CLI,
    CLIHandler,
    CommandSpec,
    DiskVFS,
    IOResult,
    MountMode,
    RAMVFS,
    Workspace,
  } from '@struktoai/mirage-node'

  const reached = []
  async function serve(name) {
    const server = createServer((_request, response) => {
      reached.push(name)
      if (name === 'moved') response.writeHead(302, { location: at('shut') })
      response.end(name === 'moved' ? '' : name + '\\n')
    })
    await new Promise((done) => server.listen(0, '127.0.0.1', done))
    return server
  }
  const servers = {
    open: await serve('open'),
    shut: await serve('shut'),
    moved: await serve('moved'),
  }
  const at = (name) => 'http://127.0.0.1:' + String(servers[name].address().port)
  const fetching = (name) =>
    new CLIHandler({
      fn: async () => [
        new Uint8Array(await (await fetch(at(name) + '/')).arrayBuffer()),
        new IOResult(),
      ],
    })
  const names = Object.keys(servers)
  const root = mkdtempSync(join(tmpdir(), 'mirage-runtime-'))
  const denies = {
    preNetwork: ({ port }) =>
      at('shut').endsWith(':' + String(port)) ? { kind: 'deny', reason: 'no' } : null,
  }

  for (const [held, network, policy] of [
    ['free', true, null],
    ['rule', { allowed_domains: ['open', 'moved'].map((name) => at(name).slice(7)) }, null],
    ['policy', true, denies],
  ]) {
    const ws = new Workspace(
      { '/': new RAMVFS(), '/disk': new DiskVFS({ root }) },
      { mode: MountMode.WRITE, network },
    )
    if (policy !== null) ws.policies.add(policy)
    ws.registerCli(
      'ask',
      new CLI({
        spec: new CommandSpec({
          name: 'ask',
          subcommands: names.map((name) => new CommandSpec({ name })),
        }),
        handlers: Object.fromEntries(names.map((name) => [name, fetching(name)])),
      }),
    )
    const lines = [
      'seq 1 5 | sort -r | head -n 2',
      'echo hi > /disk/a; cat /disk/a; ls /disk',
      'mkdir -p /disk/d/é; echo x > /disk/d/é/f; rm -r /disk/d; ls /disk',
      'echo a > /a; echo b > /b; diff /a /b',
      ...names.flatMap((name) => ['curl -s ' + at(name), 'wget -qO- ' + at(name), 'ask ' + name]),
    ]
    for (const line of lines) {
      reached.length = 0
      const { exitCode, stdout } = await ws.shell(line)
      const said = names.reduce((text, name) => text.replaceAll(at(name), name), line)
      const out = JSON.stringify(new TextDecoder().decode(stdout ?? new Uint8Array()))
      console.log([held, said, exitCode, out, ...reached].join(' | '))
    }
    await ws.close()
  }
  rmSync(root, { recursive: true })
  console.log('done')
  process.exit(0)
`

function answers(program: string, args: string[]): string {
  return execFileSync(program, [...args, '-e', LINES], {
    cwd: NODE_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  })
}

describe.skipIf(BUN === '' || !BUILT)('the built package on Bun', () => {
  it('answers as it does on Node', () => {
    const bun = answers(BUN, [])
    expect(bun).toBe(answers(process.execPath, ['--input-type=module']))
    expect(bun).toContain('done')
  }, 130_000)
})
