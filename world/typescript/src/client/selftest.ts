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

import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { RunSnapshot } from '../engine/types.ts'
import { PACKAGE, SRC } from '../paths.ts'
import { begin, simFor, start } from './process.ts'
import { Run } from './run.ts'
import { Task } from './task.ts'
import { documentOf } from './world.ts'

// What a caller gets from `start`: a sim that answers until its `stop`, and a
// failure that says why for one that never announced. And what a task's
// `start` does: a run of its own on each service's sim, loaded with its world,
// on a sim this process runs or one it starts, which ends with this process;
// and what its snapshot holds, which a load puts back.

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
  const sim = await start('trello', { env: { SIMWORLD_ADVERTISE_HOST: 'localhost' } })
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

// One JSON value a line, as a world's table holds its rows.
function jsonl(...rows: object[]): string {
  return rows.map((row) => `${JSON.stringify(row)}\n`).join('')
}

// A Slack file row, the file it names left to each world.
const TS = '1767225600.000100'
const NOTE = {
  id: 'F1',
  channelId: 'C1',
  messageTs: TS,
  name: 'note.txt',
  title: 'note',
  mimetype: 'text/plain',
  filetype: 'text',
}

// A Trello world and a Slack world whose file row names a file of its own,
// and a task file naming both by folders beside it.
async function worlds(root: string): Promise<string> {
  await mkdir(join(root, 'trello'))
  await writeFile(join(root, 'trello', 'workspaces.jsonl'), jsonl({ id: 'w1', name: 'team' }))
  await mkdir(join(root, 'slack', 'blobs'), { recursive: true })
  await writeFile(join(root, 'slack', 'blobs', 'note.txt'), 'hello from a world\n')
  await writeFile(
    join(root, 'slack', 'channels.jsonl'),
    jsonl({ id: 'C1', name: 'general', kind: 'channel', created: 1767225600 }),
  )
  await writeFile(
    join(root, 'slack', 'messages.jsonl'),
    jsonl({ channelId: 'C1', ts: TS, userId: 'U1', text: 'see the note' }),
  )
  await writeFile(
    join(root, 'slack', 'files.jsonl'),
    jsonl({ ...NOTE, contentPath: 'blobs/note.txt' }),
  )
  const task = join(root, 'task.json')
  const named = { name: 'incident', worlds: { trello: 'trello', slack: 'slack' } }
  await writeFile(task, JSON.stringify(named))
  return task
}

// How many runs the sim at `url` holds.
async function runs(url: string): Promise<number> {
  const res = await fetch(`${url}/_world/health`)
  return ((await res.json()) as { runs: number }).runs
}

// What a task that must fail to start said, '' for one that started.
async function startRefusal(task: Task): Promise<string> {
  try {
    await task.start()
  } catch (err) {
    return String(err)
  }
  await task.stop()
  return ''
}

// What a task that must fail to load `snapshot` said, '' for one that loaded.
async function loadRefusal(task: Task, snapshot: Record<string, RunSnapshot>): Promise<string> {
  try {
    await task.load(snapshot)
  } catch (err) {
    return String(err)
  }
  await task.stop()
  return ''
}

async function tasks(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'simworld-task-'))
  const trello = await start('trello')
  try {
    const idle = await runs(trello.url)
    const task = await Task.read(await worlds(root))
    await task.start()
    const board = task.run('trello')
    check(
      'a task runs on the sim this process runs, named after the task',
      board.url === `${trello.url}/_run/incident`,
      board.url,
    )
    const rows = await board.rows('workspaces')
    check('its run holds the world of the folder', rows.length === 1, JSON.stringify(rows))
    const chat = task.run('slack')
    const slack = await simFor('slack')
    check(
      'and starts a sim for a service this process runs none for',
      chat.url === `${slack.url}/_run/incident`,
      chat.url,
    )
    const [note] = await chat.rows<{ size: number; blob: string | null }>('files', { id: 'F1' })
    const bytes = Buffer.from(note?.blob ?? '', 'base64').toString('utf8')
    check(
      'a file a row names goes with its world, kept in the row',
      note?.size === 19 && bytes === 'hello from a world\n',
      JSON.stringify(note),
    )
    await board.replaceRows({ workspaces: [] })
    await task.reset()
    check('a reset puts its world back', (await board.rows('workspaces')).length === 1)
    const taken = await task.snapshot()
    check(
      "a task's snapshot holds each service's run",
      Object.keys(taken).sort().join() === 'slack,trello' && taken.slack?.service === 'slack',
      Object.keys(taken).join(),
    )
    await board.replaceRows({ workspaces: [] })
    await task.load(taken)
    check('a load puts the snapshot back', (await board.rows('workspaces')).length === 1)
    await board.replaceRows({ workspaces: [] })
    const given = { ...taken }
    const reading = task.snapshot()
    const loading = task.load(given)
    delete given.trello
    await reading
    await loading
    check(
      'a load reads its snapshot when it is called, not when its turn comes',
      (await board.rows('workspaces')).length === 1,
    )
    await task.stop()
    check(
      'a stop drops its runs and leaves the sims serving',
      (await runs(trello.url)) === idle && (await health(slack.url)) === 'slack',
    )
    const quiet = await runs(slack.url)

    const fork = new Task({ trello: { workspaces: [] }, slack: { channels: [] } }, { name: 'fork' })
    await fork.load(taken)
    const forked = fork.run('trello')
    check(
      'a task not started starts from a snapshot',
      (await forked.rows('workspaces')).length === 1 &&
        fork.run('slack').url === `${slack.url}/_run/fork`,
      forked.url,
    )
    await forked.replaceRows({ workspaces: [] })
    await fork.reset()
    check(
      "and a reset puts back the snapshot's world, not its own",
      (await forked.rows('workspaces')).length === 1,
    )
    await fork.stop()
    const seededTeam = new Task({ trello: join(root, 'trello') }, { tenants: { trello: ['team'] } })
    await seededTeam.start()
    const teamTaken = await seededTeam.snapshot()
    await seededTeam.stop()
    const teamFork = new Task({ trello: join(root, 'trello') })
    await teamFork.load(teamTaken)
    const team = new Run(
      teamFork.run('trello').origin,
      { 'x-simworld-tenant': 'team' },
      teamFork.name,
    )
    await team.replaceRows({ workspaces: [] })
    await teamFork.reset()
    check(
      'a loaded task resets the tenants its snapshot seeded',
      (await team.rows('workspaces')).length === 1,
    )
    await team.close(false)
    await teamFork.stop()
    const copied = new Task({ trello: join(root, 'trello') })
    await copied.start()
    const changing = structuredClone(teamTaken)
    const ahead = copied.snapshot()
    const behind = copied.load(changing)
    for (const tenant of Object.values(changing.trello?.tenants ?? {})) tenant.seeded = false
    await ahead
    await behind
    const copiedTeam = new Run(
      copied.run('trello').origin,
      { 'x-simworld-tenant': 'team' },
      copied.name,
    )
    await copiedTeam.replaceRows({ workspaces: [] })
    await copied.reset()
    check(
      "a load copies each run's snapshot when it is called",
      (await copiedTeam.rows('workspaces')).length === 1,
    )
    await copiedTeam.close(false)
    await copied.stop()
    const bare = new Run(trello.url, {}, 'bare')
    await bare.rows('workspaces')
    const unseeded = await bare.snapshot()
    await bare.close()
    const fallback = new Task({ trello: join(root, 'trello') })
    await fallback.load({ trello: unseeded })
    await fallback.run('trello').addRows({ workspaces: [{ id: 'w9', name: 'loose' }] })
    await fallback.reset()
    check(
      "a snapshot that seeded no tenant resets the task's own",
      Object.values(unseeded.tenants).every((tenant) => !tenant.seeded) &&
        (await fallback.run('trello').rows('workspaces')).length === 0,
    )
    await fallback.stop()
    const others = await loadRefusal(new Task({ trello: {} }), taken)
    check(
      'a snapshot of other services than the task has is refused',
      others.includes('has worlds for trello; the snapshot is of slack, trello'),
      others,
    )
    const broken = Object.fromEntries(
      Object.entries(taken).map(([service, run]): [string, RunSnapshot] => [
        service,
        service === 'slack' ? { ...run, schema: '0'.repeat(64) } : run,
      ]),
    )
    const unloaded = await loadRefusal(new Task({ trello: {}, slack: {} }), broken)
    check(
      'a task that fails to load leaves no run behind',
      unloaded.includes('a snapshot of another slack schema') &&
        (await runs(trello.url)) === idle &&
        (await runs(slack.url)) === quiet,
      unloaded,
    )

    const one = new Task({ mem0: { memories: [] } })
    const two = new Task({ mem0: { memories: [] } })
    await Promise.all([one.start(), two.start()])
    check(
      'tasks that start at once share one sim of a service',
      one.run('mem0').origin === two.run('mem0').origin && one.name !== two.name,
      `${one.run('mem0').origin} ${two.run('mem0').origin}`,
    )
    await one.stop()
    await two.stop()

    const inline = new Task({ trello: { workspaces: [{ id: 'w2', name: 'ops' }] } })
    await inline.start()
    const listed = await inline.run('trello').rows<{ id: string }>('workspaces')
    check(
      'rows written in a task load as its world',
      listed.map((row) => row.id).join() === 'w2',
      JSON.stringify(listed),
    )
    await inline.stop()

    const overlapped = new Task({ trello: join(root, 'trello') })
    const starting = overlapped.start()
    await overlapped.stop()
    await starting
    check(
      'a stop made while the task starts drops what it loaded',
      (await runs(trello.url)) === idle,
    )
    const twice = new Task({ trello: join(root, 'trello') })
    const both = await Promise.allSettled([twice.start(), twice.start()])
    const refused = both.flatMap((each) =>
      each.status === 'rejected' ? [String(each.reason)] : [],
    )
    check(
      'a task starts once',
      refused.length === 1 && refused[0]?.includes('is started already') === true,
      refused.join(' | '),
    )
    await twice.stop()

    await writeFile(
      join(root, 'slack', 'files.jsonl'),
      jsonl({ ...NOTE, contentPath: 'blobs/gone.txt' }),
    )
    const missing = await startRefusal(
      new Task({ trello: join(root, 'trello'), slack: join(root, 'slack') }),
    )
    check(
      "a row naming a file its world has not fails the start as the caller's",
      missing.includes('-> 400') && missing.includes('blobs/gone.txt, a file its world has not'),
      missing,
    )
    check(
      'and leaves no run behind on any sim',
      (await runs(trello.url)) === idle && (await runs(slack.url)) === quiet,
    )
  } finally {
    await trello.stop()
    await rm(root, { recursive: true, force: true })
  }
}

// A file named `__proto__` is one of the world's files like any other, kept
// as a key of its own rather than taken for the object's prototype.
async function readsEveryName(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'simworld-names-'))
  try {
    await writeFile(join(root, '__proto__'), 'kept')
    await writeFile(join(root, 'workspaces.jsonl'), jsonl({ id: 'w1', name: 'team' }))
    const { files } = await documentOf(root)
    check(
      'a file named __proto__ goes with its world',
      Object.keys(files).join() === '__proto__' &&
        Object.getOwnPropertyDescriptor(files, '__proto__')?.value === 'a2VwdA==',
      JSON.stringify(files),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

// Whether a server still answers at `origin`.
async function answers(origin: string): Promise<boolean> {
  try {
    await fetch(`${origin}/_world/health`)
    return true
  } catch {
    return false
  }
}

// A sim ends with the process that started it, however that process ends: it
// holds the sim's standard input, which the system closes even on a SIGKILL.
async function endsWithItsOwner(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'simworld-owner-'))
  try {
    const script = join(dir, 'owner.mts')
    await writeFile(
      script,
      [
        `import { Task } from ${JSON.stringify(join(SRC, 'client', 'task.ts'))}`,
        'const task = new Task({ trello: {} })',
        'await task.start()',
        "process.stdout.write(`${task.run('trello').origin}\\n`)",
        'setInterval(() => {}, 1000)',
      ].join('\n'),
    )
    const owner = spawn(process.execPath, ['--import', 'tsx', script], {
      cwd: PACKAGE,
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    const origin = await new Promise<string>((ok, bad) => {
      let said = ''
      owner.stdout.setEncoding('utf8')
      owner.stdout.on('data', (chunk: string) => {
        said += chunk
        if (said.includes('\n')) ok(said.slice(0, said.indexOf('\n')))
      })
      owner.once('exit', () => {
        bad(new Error(`the owner exited before it said its sim's origin: ${said}`))
      })
    })
    owner.kill('SIGKILL')
    const deadline = Date.now() + 20_000
    while ((await answers(origin)) && Date.now() < deadline) await delay(100)
    check('a sim ends when the process that started it is killed', !(await answers(origin)), origin)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

await starts()
await passesItsOptions()
await failures()
await readsEveryName()
await tasks()
await endsWithItsOwner()
process.stdout.write(`client selftest: ${String(checks)} checks passed\n`)
