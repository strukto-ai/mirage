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

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { text } from 'node:stream/consumers'

import { Workspace } from '@struktoai/mirage-core'
import { SLACK } from '@struktoai/mirage-core/clis/slack'

const VERSION = '4.17.0'
const TOKEN = 'xoxb-local-test'
const OFFLINE = 'http://127.0.0.1:1'

// Each input must fail locally, before a request. The shared CLI battery
// exercises successful calls against the Slack simulator on both hosts.
const CASES = [
  [],
  ['-X', 'GET'],
  ['-XGET', 'api.test', 'bad'],
  ['--no-color', '-s', 'api.test', 'bad'],
  ['--json', '{}', 'chat.postMessage', '--data', 'text=test'],
  ['--data=text=test', 'chat.postMessage', '--json={}'],
  ['--jso', '{}', 'api.test'],
  ['auth.test', 'bad'],
  ['api.test', '--json', '', 'bad'],
  ['api.test', '--data=', 'bad'],
  ['--data', '', 'api.test', 'bad'],
  ['--json=', 'api.test', 'bad'],
  ['api.test', '--json=', '--data='],
  ['api.test', '{}', 'bad'],
  ['api.test', '  {"field":true}'],
  ['chat.postMessage', 'channel=C1', 'text=x=y', 'bad "word"'],
  ['conversations.history', 'channel=C1', '--limit', '5'],
  ['users.list', '-z'],
  ['users.info', '--json'],
  ['users.info', '--data'],
  ['users.info', '--jso', '{}'],
  ['users.info', '--method'],
  ['chat.postMessage', '--json', '{}', '--data', 'text=test'],
  ['chat.postMessage', '--data=text=test', '--json={}'],
]

async function reference(binary: string, home: string, args: string[]) {
  const child = spawn(binary, ['--skip-update', '--no-color', ...args], {
    cwd: home,
    env: {
      HOME: home,
      PATH: process.env.PATH,
      SLACK_BOT_TOKEN: TOKEN,
      SLACK_DISABLE_TELEMETRY: 'true',
      HTTP_PROXY: OFFLINE,
      HTTPS_PROXY: OFFLINE,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
  })
  const [exit, stdout, stderr] = await Promise.all([
    new Promise<number | null>((done, fail) => {
      child.once('error', fail)
      child.once('close', done)
    }),
    text(child.stdout),
    text(child.stderr),
  ])
  return { exit, stdout, stderr }
}

async function main(): Promise<void> {
  assert(process.env.SLACK_BIN, 'Set SLACK_BIN to the pinned Slack CLI binary')
  const binary = resolve(process.env.SLACK_BIN)
  const home = await mkdtemp(join(tmpdir(), 'slack-conformance-'))
  const ws = new Workspace({})
  try {
    const version = await reference(binary, home, ['--version'])
    assert.equal(version.exit, 0, version.stderr)
    assert.equal(version.stdout.trim(), `Using slack v${VERSION}`)
    const help = await reference(binary, home, ['api', '--help'])
    assert.equal(help.exit, 0, help.stderr)
    const usage = 'slack api <method> [key=value ...] [flags]'
    assert(help.stdout.includes(usage))
    assert.equal((await reference(binary, home, ['help', 'api'])).stdout, help.stdout)
    const flags = new Set<string>()
    for (const match of help.stdout.matchAll(/^ +(?:(-\w), +)?(--[\w-]+)/gm)) {
      if (match[1]) flags.add(match[1])
      if (match[2]) flags.add(match[2])
    }
    const api = SLACK.spec.subcommands.find((node) => node.name === 'api')
    assert(api && api.subcommands.length > 0)
    for (const method of api.subcommands) {
      for (const arg of method.arguments)
        for (const name of arg.names)
          if (name.startsWith('-'))
            assert(flags.has(name), `${method.name}: unsupported flag ${name}`)
    }
    ws.registerCli('slack', SLACK, { token: TOKEN, baseUrl: OFFLINE })
    const apiHelp = await ws.shell('slack help api')
    assert.equal(apiHelp.exitCode, 0)
    assert.equal(apiHelp.stdoutText, (await ws.shell('slack api --help')).stdoutText)
    assert(apiHelp.stdoutText.includes(usage))
    for (const flag of ['-X', '--method', '--json', '--data']) {
      assert(apiHelp.stdoutText.includes(flag), flag)
    }
    for (const args of CASES) {
      const line = `slack api ${args.map((arg) => `'${arg}'`).join(' ')}`
      const expected = await reference(binary, home, ['api', ...args])
      assert.equal(expected.exit, 1, line)
      const actual = await ws.shell(line)
      // Slack points to its private log. Mirage's Cobra parser appends
      // usage for flag errors. Compare the complete diagnostic between them.
      const diagnostic = expected.stderr.replace(/^Check [^\n]+ for error logs\n/, '').trimEnd()
      const message = actual.stderrText.split('\n\nUsage:  slack api ', 1)[0]?.trimEnd()
      assert.equal(actual.exitCode, expected.exit, line)
      assert.equal(actual.stdoutText, expected.stdout, line)
      assert.equal(message, diagnostic, line)
    }
    console.log(
      `Slack CLI v${VERSION} matched API flags and ${CASES.length} offline parser refusals`,
    )
  } finally {
    await ws.close()
    await rm(home, { recursive: true, force: true })
  }
}

await main()
