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

import { ok, rejects, throws } from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { mock } from 'node:test'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { RunSnapshot } from '../engine/types.ts'
import { PACKAGE, SRC } from '../paths.ts'
import { HuggingFace, S3 } from './connectors.ts'
import { begin, simFor, start } from './process.ts'
import { Run } from './run.ts'
import { HFHub, Slack, Trello } from './services.ts'
import { World } from './task.ts'
import { workflows } from './workflows.ts'
import { Data, Dataset, documentOf } from './world.ts'

// What a caller gets from `start`: a sim that answers until its `stop`, and a
// failure that says why for one that never announced. And what a world's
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
// and a world file naming both by folders beside it.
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
  const world = join(root, 'world.json')
  const named = { name: 'incident', services: { trello: 'trello', slack: 'slack' } }
  await writeFile(world, JSON.stringify(named))
  return world
}

// How many runs the sim at `url` holds.
async function runs(url: string): Promise<number> {
  const res = await fetch(`${url}/_world/health`)
  return ((await res.json()) as { runs: number }).runs
}

// What a world that must fail to start said, '' for one that started.
async function startRefusal(world: World): Promise<string> {
  try {
    await world.start()
  } catch (err) {
    return String(err)
  }
  await world.stop()
  return ''
}

// What a world that must fail to load `snapshot` said, '' for one that loaded.
async function loadRefusal(world: World, snapshot: Record<string, RunSnapshot>): Promise<string> {
  try {
    await world.load(snapshot)
  } catch (err) {
    return String(err)
  }
  await world.stop()
  return ''
}

async function postMessage(url: string, tenant: string): Promise<number> {
  const response = await fetch(`${url}/api/chat.postMessage`, {
    method: 'POST',
    headers: { Authorization: `Bearer xoxb-${tenant}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'C1', text: 'incident' }),
    signal: AbortSignal.timeout(5000),
  })
  const body = (await response.json()) as { ok?: boolean }
  if (response.status === 200 && !body.ok) throw new Error(JSON.stringify(body))
  return response.status
}

async function accountControls(root: string): Promise<void> {
  const worlds = { slack: join(root, 'slack') }
  const single = new World(worlds, { accounts: { slack: ['eng'] } })
  await single.start()
  try {
    const slack = single.service('slack')
    await slack.response('POST', '/api/chat.postMessage', { status: 429 })
    check('a fault targets the only seeded tenant', (await postMessage(slack.url, 'eng')) === 429)
    check('the next post succeeds', (await postMessage(slack.url, 'eng')) === 200)
    const run = new Run(slack.origin, {})
    try {
      await run.reset({ world: { accounts: { eng: worlds.slack } } })
      await run.beforeNext([['POST', '/api/chat.postMessage']], () =>
        run.reset({ world: { accounts: { ops: worlds.slack } } }),
      )
      check(
        'a held request keeps its original account when a second account is seeded',
        (await postMessage(run.url, 'eng')) === 200 &&
          (await run.account('eng').rows('messages', { text: 'incident' })).length === 1 &&
          (await run.account('ops').rows('messages', { text: 'incident' })).length === 0,
      )
      const channels = [{ tenant: 'ops', id: 'C9', name: 'wrong', created: 1, kind: 'channel' }]
      await rejects(
        run.reset({ world: { accounts: { eng: { channels } } } }),
        /row names tenant ops/,
      )
      check(
        'a rejected account reset leaves both accounts intact',
        (await run.account('ops').rows('channels', { id: 'C9' })).length === 0 &&
          (await run.account('eng').rows('messages', { text: 'incident' })).length === 1,
      )
    } finally {
      await run.close()
    }
    check(
      'rows select the same tenant',
      (await slack.state.get('messages', { text: 'incident' })).length === 1,
    )
  } finally {
    await single.stop()
  }

  const world = new World(worlds, { accounts: { slack: ['eng', 'ops'] } })
  await world.start()
  try {
    throws(() => world.service('slack', { account: '' }), /invalid account/)
    throws(() => world.service('slack', { account: 'typo' }), /unknown account/)
    throws(() => world.service('slack'), /multiple accounts/)
    const eng = world.service('slack', { account: 'eng' })
    const ops = world.service('slack', { account: 'ops' })
    const slack = new Run(eng.origin, {}, world.name)
    await eng.raw.recordRequests()
    await eng.response('POST', '/api/chat.postMessage', { status: 429 })
    const taken = await world.snapshot()
    check('a post to another tenant skips the fault', (await postMessage(slack.url, 'ops')) === 200)
    check('the intended tenant hits it', (await postMessage(slack.url, 'eng')) === 429)
    check(
      'only its requests were recorded',
      (await eng.raw.requests()).join() === 'POST /api/chat.postMessage',
    )
    const report = await eng.raw.requestReport()
    check(
      'requestReport exposes accounting fields and summary',
      report.requests.length === 1 &&
        report.requests[0]?.status === 429 &&
        report.requests[0]?.source === 'fault' &&
        report.requests[0]?.outcome === 'finished' &&
        report.summary.peak_in_flight === 1,
    )
    const stopped = await eng.raw.stopRequests()
    check(
      'stopRequests returns report and stops recording',
      stopped.requests.length === 1 && (await eng.raw.requestReport()).requests.length === 0,
    )
    check('profile starts unset', (await eng.raw.profile()) === null)
    const savedProfile = await eng.raw.setProfile({ default: { delay_ms: 0 } })
    check(
      'profile set/get/clear are tenant-scoped',
      savedProfile.default?.delay_ms === 0 &&
        (await eng.raw.profile())?.default?.delay_ms === 0 &&
        (await ops.raw.profile()) === null &&
        (await eng.raw.clearProfile())?.default?.delay_ms === 0 &&
        (await eng.raw.profile()) === null,
    )
    const where = { text: 'incident' }
    check(
      'only the successful post landed',
      (await eng.state.get('messages', where)).length === 0 &&
        (await ops.state.get('messages', where)).length === 1,
    )
    await world.load(taken)
    check(
      'load restores the fault and both views',
      (await postMessage(slack.url, 'eng')) === 429 &&
        (await ops.state.get('messages', where)).length === 0,
    )
    await ops.raw.beforeNext([['POST', '/api/chat.postMessage']], () => ops.state.delete('files'))
    check(
      'a held request is released on its own tenant',
      (await postMessage(slack.url, 'ops')) === 200 &&
        (await ops.state.get('files')).length === 0 &&
        (await eng.state.get('files')).length === 1,
    )
    const files = '/_world/rows/files'
    const queried = await slack.call<{ rows: unknown[] }>('GET', files + '?_tenant=ops')
    const authorized = await slack.call<{ rows: unknown[] }>('GET', files, {
      headers: { authorization: 'Bearer xoxb-ops' },
    })
    check('raw calls keep explicit selectors', !queried.rows.length && !authorized.rows.length)
    await slack.load(await slack.snapshot())
    await slack.reset({ tenants: ['eng'] })
    await rejects(slack.rows('files'), /multiple accounts/)
    check(
      'a scoped reset leaves the other tenant intact',
      (await ops.state.get('files')).length === 0,
    )
    await world.reset()
    check('the account view survives reset', (await ops.state.get('files')).length === 1)
  } finally {
    await world.stop()
  }
}

async function hubConcurrentReads(): Promise<void> {
  let lookups = 0
  await using server = createServer((req, res) => {
    if (req.url?.includes('/revision/')) {
      lookups++
      if (lookups === 1) res.write('{')
      else res.end(JSON.stringify({ sha: 'b'.repeat(40) }))
    } else res.end(JSON.stringify([{ type: 'directory', path: 'test' }]))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  ok(address && typeof address !== 'string')
  const hub = new HuggingFace({ endpoint: 'http://127.0.0.1:' + String(address.port) })
  const controller = new AbortController()
  const clock = mock.method(AbortSignal, 'timeout', () => controller.signal, { times: 1 })
  try {
    const waiting = once(server, 'request')
    const first = rejects(hub.keys('team/bench'), { name: /^(Timeout|Abort)Error$/ })
    await waiting
    const second = hub.keys('team/bench')
    controller.abort(new DOMException('First deadline', 'TimeoutError'))
    await first
    const names = await second
    await hub.keys('team/bench')
    check(
      'a later Hub reader retries a timed-out lookup and pins the result',
      names.join() === 'test' && lookups === 2,
    )
  } finally {
    clock.mock.restore()
    server.closeAllConnections()
  }
}

async function hubDeadline(): Promise<void> {
  throws(() => new HuggingFace({ timeoutMs: 0 }), RangeError)
  let downloading = false
  await using server = createServer((req, res) => {
    if (req.url?.includes('/revision/')) res.end(JSON.stringify({ sha: 'a'.repeat(40) }))
    else if (req.url?.includes('/tree/')) res.end(JSON.stringify([{ type: 'file', path: 'data' }]))
    else {
      downloading = true
      res.write('partial')
      res.setTimeout(5000, () => res.destroy())
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  ok(address && typeof address !== 'string')
  const hub = new HuggingFace({
    endpoint: 'http://127.0.0.1:' + String(address.port),
    timeoutMs: 1000,
  })
  await rejects(hub.read('team/bench'), { name: /^(Timeout|Abort)Error$/ })
  check('Hub deadline covers a stalled file body', downloading)
}

async function hubDataset(): Promise<void> {
  const repo = 'datasets/team/benchmark'
  const sha = 'a'.repeat(40)
  const createdAt = '2026-01-01T00:00:00.000Z'
  const files: Record<string, Uint8Array> = {}
  for (let n = 0; n <= 50; n++) {
    const path = 'data/test/case-' + String(n).padStart(2, '0') + '/slack/channels.jsonl'
    files[path] = Buffer.from('{"id":"C1","name":"incident","kind":"channel","created":1}')
  }
  files['data/test/case-50/slack/docs/a #1.bin'] = Buffer.from([255, 0])
  const data = new Data({
    tables: {
      repos: [
        { kind: 'datasets', namespace: 'team', name: 'benchmark', sourceDir: 'data', createdAt },
      ],
      commits: [{ repo, sha, message: 'initial', createdAt }],
      refs: [{ repo, refType: 'branch', name: 'main', sha }],
    },
    files,
  })
  await using library = await new World({ 'hf-hub': new HFHub(data, { account: 'team' }) }).start()
  const hub = library.service('hf-hub')
  const connector = new HuggingFace({ endpoint: hub.url + '///', token: 'team' })
  const cases = new Dataset('hf://datasets/team/benchmark/test', { connector })
  const names = await connector.keys(cases.root + '///')
  check('Hub roots and endpoints accept trailing slashes', names.length === 51)
  const last = await cases.get(-1).get('slack').load()
  check(
    'Hub datasets page through directories and preserve binary attachments',
    last.document().files['docs/a #1.bin'] === '/wA=',
  )
  await hub.state.delete('refs')
  await using world = await new World({ slack: new Slack(cases.get(0).get('slack')) }).start()
  const channels = await world.service('slack').state.get('channels')
  check('Hub connector pins the revision across selections', channels[0]?.name === 'incident')
  await rejects(cases.get('missing').load(), /no files/)
  await rejects(new Dataset('team/missing', { connector }).load(), /status 404/)
}

async function s3Dataset(): Promise<void> {
  const files = new Map([
    ['test/a/slack/channels.jsonl', Buffer.from('{"id":"C1"}')],
    ['test/a/slack/docs/blob', Buffer.from([0, 255])],
  ])
  const reads: string[] = []
  const connector = new S3({
    listObjectsV2({ Bucket, Prefix, Delimiter, ContinuationToken }) {
      if (Bucket !== 'benchmarks') throw new Error('unexpected bucket')
      if (Prefix === 'bad/') return Promise.resolve({ Contents: [{ Key: 'another/data' }] })
      if (Prefix === 'loop/')
        return Promise.resolve({ IsTruncated: true, NextContinuationToken: 'same' })
      const second = ContinuationToken === 'next'
      const page = second ? {} : { IsTruncated: true, NextContinuationToken: 'next' }
      if (Delimiter === '/' && Prefix === 'test/') {
        return Promise.resolve({
          ...page,
          CommonPrefixes: [{ Prefix: second ? 'test/a/' : 'test/b/' }],
        })
      }
      const key = [...files.keys()][Number(second)]
      return Promise.resolve({
        ...page,
        Contents: Prefix === 'test/a/slack/' ? [{ Key: Prefix }, { Key: key }] : [],
      })
    },
    getObject({ Bucket, Key }) {
      const bytes = files.get(Key)
      if (Bucket !== 'benchmarks' || !bytes) throw new Error('unexpected object')
      reads.push(Key)
      return Promise.resolve({ Body: { transformToByteArray: () => Promise.resolve(bytes) } })
    },
  })
  const source = new Dataset('s3://benchmarks', { connector })
  const picked = source.get('test').get(0).get('slack')
  check('S3 selection is lazy', !reads.length)
  const result = await picked.load()
  check(
    'S3 lists all pages and reads only the selected prefix',
    JSON.stringify(result.tables.channels) === '[{"id":"C1"}]' &&
      result.document().files['docs/blob'] === 'AP8=' &&
      reads.join() === [...files.keys()].join(),
  )
  await rejects(source.get('bad').load(), /outside/)
  await rejects(source.get('loop').load(), /continuation/)
  await rejects(source.get('missing').load(), /no files/)
}

async function datasets(root: string): Promise<void> {
  const split = new Dataset(root).get('test')
  const first = split.get(0).get('slack')
  for (const name of ['beta', 'alpha', 'gamma']) {
    const folder = join(root, 'test', name, 'slack')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'raw'), name)
  }
  await writeFile(join(root, 'test', 'README.md'), 'ignored')
  const raw = async (data: Dataset) => new TextDecoder().decode((await data.load()).files.raw)
  check(
    'positions count only directories in lexicographic order',
    (await raw(first)) === 'alpha' &&
      (await raw(split.get('alpha/slack'))) === 'alpha' &&
      (await raw(split.get(1).get('slack'))) === 'beta' &&
      (await raw(split.get(2).get('slack'))) === 'gamma' &&
      (await raw(split.get(-1).get('slack'))) === 'gamma',
  )
  await mkdir(join(root, 'test', 'aardvark'))
  check(
    'the dataset keeps its original ordering',
    (await raw(split.get(0).get('slack'))) === 'alpha',
  )
  for (const index of [3, -4]) {
    await rejects(split.get(index).load(), /out of range for 3 entries/)
  }
  throws(() => split.get(0.5), /strings or integers/)
  const named = new Dataset('memory://root/', {
    connector: { read: (path) => Promise.resolve({ raw: Buffer.from(path) }) },
  })
  check('named keys need no listing', (await raw(named.get('eng'))) === 'memory://root/eng')
  await rejects(named.get(0).load(), /keys/)

  const channel = { id: 'C1', name: 'general', kind: 'channel', created: 1 }
  const sources = new Map<string, Record<string, Uint8Array>>([
    ['memory://case/slack', { 'channels.jsonl': Buffer.from(JSON.stringify(channel)) }],
    ['memory://case/trello', { 'workspaces.jsonl': Buffer.from('{"id":"w1","name":"Team"}') }],
  ])
  const listings: string[] = []
  const connector = {
    keys(path: string) {
      listings.push(path)
      return Promise.resolve(['case', 'another'])
    },
    read(path: string) {
      const bytes = sources.get(path)
      if (!bytes) throw new Error('unexpected read of ' + path)
      sources.delete(path)
      return Promise.resolve(bytes)
    },
  }
  const dataset = new Dataset('memory://', { connector }).get(0)
  for (const path of ['', '../elsewhere', '/top', 'a/./b', 'a\\b']) {
    throws(() => dataset.get(path), /relative dataset path/)
  }
  await rejects(new Dataset('s3://bucket/case').load(), /explicit connector/)
  const bytes = new Data({ files: { 'raw.bin': Uint8Array.of(255, 0) } })
  check(
    'inline bytes encode at the simulator boundary',
    bytes.document().files['raw.bin'] === '/wA=',
  )
  check('a service defaults to Data', new Slack().data instanceof Data)
  throws(() => new World({ slack: new Trello() }), /expected slack/)
  throws(() => new World({ slack: [] }), /at least one account/)
  throws(() => new World({ slack: [new Slack()] }), /needs an account/)
  throws(() => new Slack(undefined, { account: '' }), /invalid account/)
  const engConfig = new Slack(dataset.get('slack'), { account: 'eng' })
  throws(() => new World({ slack: [engConfig, engConfig] }), /duplicate slack account/)
  const ops = new Data({ tables: { channels: [{ ...channel, id: 'C2', name: 'operations' }] } })
  const configured = new World({
    slack: [engConfig, new Slack(ops, { account: 'ops' })],
    trello: new Trello(dataset.get('trello')),
  })
  check('selection is lazy', sources.size === 2 && listings.length === 0)
  await using world = await configured.start()
  check('each service reads its own directory', sources.size === 0)
  const eng = world.service('slack', { account: 'eng' })
  const other = world.service('slack', { account: 'ops' })
  const board = world.service('trello')
  check(
    'one connector supplies both services',
    (await board.state.get('workspaces'))[0]?.name === 'Team',
  )
  check('inline rows stay separate', (await other.state.get('channels'))[0]?.name === 'operations')
  await eng.state.delete('channels')
  const taken = await world.snapshot()
  await world.reset()
  check('reset works offline', (await eng.state.get('channels'))[0]?.name === 'general')
  await world.load(taken)
  check('load works offline', (await eng.state.get('channels')).length === 0)
  check('services share a single case listing', listings.join() === 'memory://')
  await using empty = await new World({ slack: new Slack() }).start()
  check('no implicit examples', (await empty.service('slack').state.get('channels')).length === 0)
}

async function accountData(root: string): Promise<void> {
  const channel = { id: 'C1', name: 'sales', kind: 'channel', created: 1 }
  const actor = { id: 'U2', name: 'pat', realName: 'Pat', email: 'pat@example.test' }
  const accounts = { TENG: 'slack', TSALES: { channels: [channel], users: [actor] } }
  const path = join(root, 'accounts.json')
  await writeFile(path, JSON.stringify({ services: { slack: { accounts } } }))
  const configured = await World.read(path)
  const taken = await (async () => {
    await using world = await configured.start()
    const eng = world.service('slack', { account: 'TENG' })
    const sales = world.service('slack', { account: 'TSALES' })
    check(
      'separate account files on one endpoint',
      eng.url === sales.url &&
        (await eng.state.get('files')).length === 1 &&
        (await sales.state.get('files')).length === 0,
    )
    for (const [token, team, user, name] of [
      ['xoxb-TENG', 'TENG', 'UBOT', 'general'],
      ['xoxb-TSALES', 'TSALES', 'UBOT', 'sales'],
      ['xoxp-TSALES.U2', 'TSALES', 'U2', 'sales'],
    ] as const) {
      const headers = { Authorization: `Bearer ${token}` }
      const auth = await fetch(eng.url + '/api/auth.test', { method: 'POST', headers })
      const identity = (await auth.json()) as { team_id: string; user_id: string }
      const list = await fetch(eng.url + '/api/conversations.list', { headers })
      const data = (await list.json()) as { channels: { name: string }[] }
      check(
        `Slack identifies ${user} in ${team} and serves its channels`,
        identity.team_id === team &&
          identity.user_id === user &&
          data.channels.map((c) => c.name).join() === name,
      )
    }
    await sales.state.insert('channels', { ...channel, id: 'C2', name: 'new' })
    const where = { id: 'C2' }
    check(
      'state changes are scoped to one account',
      (await sales.state.update('channels', { where, values: { name: 'edited' } })) === 1 &&
        (await sales.state.get('channels', { name: 'edited' })).length === 1 &&
        (await eng.state.get('channels', where)).length === 0 &&
        (await sales.state.delete('channels', where)) === 1,
    )
    await sales.state.delete('channels')
    const snapshot = await world.snapshot()
    await world.reset()
    check('reset restores the sales data', (await sales.state.get('channels'))[0]?.name === 'sales')
    return snapshot
  })()
  throws(() => configured.service('slack'), /not started/)
  const fork = new World({ slack: {} })
  await fork.load(taken)
  try {
    const sales = fork.service('slack', { account: 'TSALES' })
    check('the snapshot holds the deletion', (await sales.state.get('channels')).length === 0)
    await fork.reset()
    check(
      'a loaded world resets accounts from their own seeds',
      (await sales.state.get('channels'))[0]?.name === 'sales' &&
        (await fork.service('slack', { account: 'TENG' }).state.get('files')).length === 1,
    )
  } finally {
    await fork.stop()
  }
}

async function removeResponses(root: string): Promise<void> {
  const route = '/api/chat.postMessage'
  const chat = join(root, 'slack')
  await using world = await new World({ slack: { accounts: { eng: chat, ops: chat } } }).start()
  const eng = world.service('slack', { account: 'eng' })
  const ops = world.service('slack', { account: 'ops' })
  const first = await eng.response('POST', route, { status: 429, times: 3 })
  const second = await eng.response('POST', route, { status: 503 })
  await ops.response('POST', route, { status: 502 })
  check('the first rule fires', (await postMessage(eng.url, 'eng')) === 429)
  const taken = await world.snapshot()
  check(
    'only the remaining uses of one rule are removed',
    (await first.remove()) &&
      !(await first.remove()) &&
      (await postMessage(eng.url, 'eng')) === 503 &&
      !(await second.remove()) &&
      (await postMessage(eng.url, 'eng')) === 200,
  )
  await world.load(taken)
  check(
    'a handle still selects the restored rule',
    (await first.remove()) && (await postMessage(eng.url, 'eng')) === 503,
  )
  await eng.response('POST', route, { status: 403 })
  await eng.clearResponses()
  check(
    'clearing one account leaves the other armed and the data intact',
    (await postMessage(eng.url, 'eng')) === 200 &&
      (await postMessage(ops.url, 'ops')) === 502 &&
      (await eng.state.get('messages', { text: 'incident' })).length === 1,
  )
  await world.reset()
  const fresh = await eng.response('POST', route, { status: 408 })
  check(
    'a stale handle after reset cannot remove a new response',
    !(await first.remove()) && (await fresh.remove()),
  )
}

async function tasks(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'simworld-world-'))
  const trello = await start('trello')
  try {
    const idle = await runs(trello.url)
    const world = await World.read(await worlds(root))
    await world.start()
    const board = world.service('trello')
    check(
      'a world runs on the sim this process runs, named after the world',
      board.url === `${trello.url}/_run/incident`,
      board.url,
    )
    const rows = await board.state.get('workspaces')
    check('its run holds the world of the folder', rows.length === 1, JSON.stringify(rows))
    const chat = world.service('slack')
    const slack = await simFor('slack')
    check(
      'and starts a sim for a service this process runs none for',
      chat.url === `${slack.url}/_run/incident`,
      chat.url,
    )
    const [note] = await chat.state.get<{ size: number; blob: string | null }>('files', {
      id: 'F1',
    })
    const bytes = Buffer.from(note?.blob ?? '', 'base64').toString('utf8')
    check(
      'a file a row names goes with its world, kept in the row',
      note?.size === 19 && bytes === 'hello from a world\n',
      JSON.stringify(note),
    )
    await board.state.delete('workspaces')
    await world.reset()
    check('a reset puts its world back', (await board.state.get('workspaces')).length === 1)
    const taken = await world.snapshot()
    check(
      "a world's snapshot holds each service's run",
      Object.keys(taken).sort().join() === 'slack,trello' && taken.slack?.service === 'slack',
      Object.keys(taken).join(),
    )
    await board.state.delete('workspaces')
    await world.load(taken)
    check('a load puts the snapshot back', (await board.state.get('workspaces')).length === 1)
    await board.state.delete('workspaces')
    const given = { ...taken }
    const reading = world.snapshot()
    const loading = world.load(given)
    delete given.trello
    await reading
    await loading
    check(
      'a load reads its snapshot when it is called, not when its turn comes',
      (await board.state.get('workspaces')).length === 1,
    )
    await world.stop()
    check(
      'a stop drops its runs and leaves the sims serving',
      (await runs(trello.url)) === idle && (await health(slack.url)) === 'slack',
    )
    const quiet = await runs(slack.url)
    await accountControls(root)
    await accountData(root)
    await datasets(root)
    await hubDataset()
    await hubDeadline()
    await hubConcurrentReads()
    await s3Dataset()
    await removeResponses(root)

    const fork = new World(
      { trello: { workspaces: [] }, slack: { channels: [] } },
      { name: 'fork' },
    )
    await fork.load(taken)
    const forked = fork.service('trello')
    check(
      'a world not started starts from a snapshot',
      (await forked.state.get('workspaces')).length === 1 &&
        fork.service('slack').url === `${slack.url}/_run/fork`,
      forked.url,
    )
    await forked.state.delete('workspaces')
    await fork.reset()
    check(
      "and a reset puts back the snapshot's world, not its own",
      (await forked.state.get('workspaces')).length === 1,
    )
    await fork.stop()
    const seededTeam = new World(
      { trello: join(root, 'trello') },
      { accounts: { trello: ['team'] } },
    )
    await seededTeam.start()
    const teamTaken = await seededTeam.snapshot()
    await seededTeam.stop()
    const teamFork = new World({ trello: join(root, 'trello') })
    await teamFork.load(teamTaken)
    const team = teamFork.service('trello', { account: 'team' })
    await teamFork.service('trello').state.delete('workspaces')
    check(
      'controls follow the tenant seeded by a load',
      (await team.state.get('workspaces')).length === 0,
    )
    await teamFork.reset()
    check(
      'a loaded world resets the tenants its snapshot seeded',
      (await team.state.get('workspaces')).length === 1,
    )
    await teamFork.stop()
    const copied = new World({ trello: join(root, 'trello') })
    await copied.start()
    const changing = structuredClone(teamTaken)
    const ahead = copied.snapshot()
    const behind = copied.load(changing)
    for (const tenant of Object.values(changing.trello?.tenants ?? {})) tenant.seeded = false
    await ahead
    await behind
    const copiedTeam = copied.service('trello', { account: 'team' })
    await copiedTeam.state.delete('workspaces')
    await copied.reset()
    check(
      "a load copies each run's snapshot when it is called",
      (await copiedTeam.state.get('workspaces')).length === 1,
    )
    await copied.stop()
    const bare = new Run(trello.url, {}, 'bare')
    await bare.rows('workspaces')
    const unseeded = await bare.snapshot()
    await bare.close()
    const fallback = new World({ trello: join(root, 'trello') })
    await fallback.load({ trello: unseeded })
    await fallback.service('trello').state.insert('workspaces', { id: 'w9', name: 'loose' })
    await fallback.reset()
    check(
      "a snapshot that seeded no tenant resets the world's own",
      Object.values(unseeded.tenants).every((tenant) => !tenant.seeded) &&
        (await fallback.service('trello').state.get('workspaces')).length === 0,
    )
    await fallback.stop()
    const others = await loadRefusal(new World({ trello: {} }), taken)
    check(
      'a snapshot of other services than the world has is refused',
      others.includes('has services trello; the snapshot is of slack, trello'),
      others,
    )
    const broken = Object.fromEntries(
      Object.entries(taken).map(([service, run]): [string, RunSnapshot] => [
        service,
        service === 'slack' ? { ...run, schema: '0'.repeat(64) } : run,
      ]),
    )
    const unloaded = await loadRefusal(new World({ trello: {}, slack: {} }), broken)
    check(
      'a world that fails to load leaves no run behind',
      unloaded.includes('a snapshot of another slack schema') &&
        (await runs(trello.url)) === idle &&
        (await runs(slack.url)) === quiet,
      unloaded,
    )

    const one = new World({ mem0: { memories: [] } })
    const two = new World({ mem0: { memories: [] } })
    await Promise.all([one.start(), two.start()])
    check(
      'tasks that start at once share one sim of a service',
      one.service('mem0').origin === two.service('mem0').origin && one.name !== two.name,
      `${one.service('mem0').origin} ${two.service('mem0').origin}`,
    )
    await one.stop()
    await two.stop()

    const inline = new World({ trello: { workspaces: [{ id: 'w2', name: 'ops' }] } })
    await inline.start()
    const listed = await inline.service('trello').state.get<{ id: string }>('workspaces')
    check(
      'rows written in a world load as its world',
      listed.map((row) => row.id).join() === 'w2',
      JSON.stringify(listed),
    )
    await inline.stop()

    const overlapped = new World({ trello: join(root, 'trello') })
    const starting = overlapped.start()
    await overlapped.stop()
    await starting
    check(
      'a stop made while the world starts drops what it loaded',
      (await runs(trello.url)) === idle,
    )
    const twice = new World({ trello: join(root, 'trello') })
    const both = await Promise.allSettled([twice.start(), twice.start()])
    const refused = both.flatMap((each) =>
      each.status === 'rejected' ? [String(each.reason)] : [],
    )
    check(
      'a world starts once',
      refused.length === 1 && refused[0]?.includes('is started already') === true,
      refused.join(' | '),
    )
    await twice.stop()

    await writeFile(
      join(root, 'slack', 'files.jsonl'),
      jsonl({ ...NOTE, contentPath: 'blobs/gone.txt' }),
    )
    const missing = await startRefusal(
      new World({ trello: join(root, 'trello'), slack: join(root, 'slack') }),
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
        `import { World } from ${JSON.stringify(join(SRC, 'client', 'task.ts'))}`,
        'const world = new World({ trello: {} })',
        'await world.start()',
        "process.stdout.write(`${world.service('trello').origin}\\n`)",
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
await workflows()
check('Jira, Confluence, Salesforce, Teams and Stripe API workflows', true)
await endsWithItsOwner()
process.stdout.write(`client selftest: ${String(checks)} checks passed\n`)
