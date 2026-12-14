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

import { begin, start } from './process.ts'

// What a caller gets from `start`: a sim that answers until its `stop`, and a
// failure that says why for one that never announced.

let checks = 0

function check(name: string, ok: boolean, detail = ''): void {
  checks += 1
  const line = `  ${ok ? 'ok  ' : 'FAIL'} ${String(checks).padStart(2, '0')} ${name}`
  process.stdout.write(detail === '' ? `${line}\n` : `${line}  [${detail}]\n`)
  if (!ok) throw new Error(`client selftest failed: ${name} ${detail}`)
}

// What a start that must fail said, '' for one that started.
async function refusal(starting: Promise<{ stop: () => Promise<void> }>): Promise<string> {
  try {
    await (await starting).stop()
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
  return ''
}

// A program that is not a sim: Node running one line.
function node(code: string): [string, string[]] {
  return [process.execPath, ['-e', code]]
}

async function health(url: string): Promise<string> {
  const res = await fetch(`${url}/_world/health`)
  return ((await res.json()) as { service: string }).service
}

async function starts(): Promise<void> {
  const sim = await start('trello')
  try {
    check('a started sim answers at its url', (await health(sim.url)) === 'trello', sim.url)
    const run = sim.run({}, 'named')
    check('a run is reached under the sim', run.url === `${sim.url}/_run/named`, run.url)
    await run.replaceRows({ workspaces: [{ id: 'w1', name: 'team' }] })
    const rows = await run.rows('workspaces')
    check('a run of it holds the rows it is given', rows.length === 1, JSON.stringify(rows))
    await run.close()
  } finally {
    await sim.stop()
  }
  let down = ''
  try {
    await health(sim.url)
  } catch (err) {
    down = String(err)
  }
  check('a stopped sim answers no more', down !== '', down)
  await sim.stop()
  check('a second stop is nothing to do', true)
}

async function passesItsOptions(): Promise<void> {
  const sim = await start('trello', undefined, { env: { SIMWORLD_ADVERTISE_HOST: 'localhost' } })
  try {
    check(
      'the sim reads the variables it is given',
      sim.url.startsWith('http://localhost:'),
      sim.url,
    )
  } finally {
    await sim.stop()
  }
}

async function failures(): Promise<void> {
  const missing = await refusal(start('no-such-service'))
  check(
    'a sim that cannot start fails with its status',
    /^no-such-service sim exited \(status \d+\) before it announced its origin/.test(missing),
    missing,
  )
  const silent = await refusal(begin('silent', node('setTimeout(() => {}, 60000)'), {}, 0.2))
  check(
    'a sim that says nothing fails as slow',
    silent === 'silent sim did not announce its origin within 0.2 s',
    silent,
  )
  const chatty = await refusal(
    begin('chatty', node("console.log('listening on 5096'); setTimeout(() => {}, 60000)")),
  )
  check(
    'a first line that names no origin fails with what it said',
    chatty === 'chatty sim said "listening on 5096" before its origin',
    chatty,
  )
  const absent = await refusal(begin('absent', ['/no/such/program', []]))
  check('a program that is not there fails as the system says', absent.includes('ENOENT'), absent)
}

await starts()
await passesItsOptions()
await failures()
process.stdout.write(`client selftest: ${String(checks)} checks passed\n`)
