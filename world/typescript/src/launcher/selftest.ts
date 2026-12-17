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
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { readFileSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { ANNOUNCE_RE } from '../engine/announce.ts'
import { LaunchAbortedError } from '../engine/errors.ts'
import { loadFixture, writeFixture } from '../engine/fixture.ts'
import type { JsonValue } from '../engine/types.ts'
import { CLI, PACKAGE, SRC, TSX, fixtures } from '../paths.ts'
import { launch as launchUnder, raceAbort } from './launch.ts'
import { knownSims, staleReadmes } from './registry.ts'
import { API_KEY } from '../sims/wandb/store.ts'

// What a launched sim has to be is INDISTINGUISHABLE from a standalone one,
// so most of this asserts the properties a merge could quietly break: two
// instances of one sim holding different worlds, a non-HTTP arm still coming
// up, and a teardown that actually closes the sockets.

const FIXTURES = fixtures()

// Every launch here reads the fixture root this selftest was run with.
const launch: typeof launchUnder = (config, announce) => launchUnder(config, announce, FIXTURES)

let checks = 0

function check(name: string, ok: boolean, detail = ''): void {
  checks += 1
  const line = `  ${ok ? 'ok  ' : 'FAIL'} ${String(checks).padStart(2, '0')} ${name}`
  process.stdout.write(detail === '' ? `${line}\n` : `${line}  [${detail}]\n`)
  if (!ok) throw new Error(`launcher selftest failed: ${name} ${detail}`)
}

function eq(name: string, got: JsonValue, want: JsonValue): void {
  const a = JSON.stringify(got)
  const b = JSON.stringify(want)
  check(name, a === b, a === b ? a : `got ${a} want ${b}`)
}

function urlOf(lines: Map<string, string>, token: string): string {
  const v = lines.get(token)
  if (v === undefined) throw new Error(`no announce for ${token}`)
  return v
}

async function repoNames(base: string): Promise<string[]> {
  const r = await fetch(`${base}/users/integ/repos`, { headers: { authorization: 'token x' } })
  const body = (await r.json()) as JsonValue
  return Array.isArray(body)
    ? body.map((x) => String((x as Record<string, JsonValue>).name ?? ''))
    : []
}

function reachable(hostPort: string): Promise<boolean> {
  const [host = '', port = ''] = hostPort.split(':')
  return new Promise<boolean>((done) => {
    const sock = createConnection({ host, port: Number(port) }, () => {
      sock.destroy()
      done(true)
    })
    sock.on('error', () => {
      done(false)
    })
    sock.setTimeout(3000, () => {
      sock.destroy()
      done(false)
    })
  })
}

async function inProcess(): Promise<void> {
  // The same sim twice, which is the reason the config is a map and not a
  // list: CI serves github seeded `cli` for the gh battery and github seeded
  // `empty` for the events battery, and the two run at once.
  const live: string[] = []
  const started = await launch(
    {
      github: { fixture: 'cli' },
      'github-empty': { sim: 'github', fixture: 'empty', token: 'GITHUB_EMPTY_URL' },
      mail: { imapPort: 0, smtpPort: 0 },
    },
    (a) => live.push(a.token),
  )
  const lines = new Map<string, string>()
  for (const inst of started) for (const a of inst.announces) lines.set(a.token, a.url)
  try {
    check('one call started three instances', started.length === 3, String(started.length))
    // Announced as each came up, in config order, so a stalled startup's log
    // names the sim it is waiting on rather than sitting empty.
    eq(
      'every announce was delivered as its sim started',
      live,
      started.flatMap((i) => i.announces.map((a) => a.token)),
    )
    check(
      'every announce line is well formed',
      [...lines].every(
        ([t, u]) =>
          ANNOUNCE_RE.test(`${t}=${u}`) || u.startsWith('imap://') || u.startsWith('smtp://'),
      ),
      [...lines.keys()].join(','),
    )

    // Two ports, not one. The merge is of processes; a shared listener would
    // be the other design and would change what a client has to know.
    const a = new URL(urlOf(lines, 'GITHUB_URL')).port
    const b = new URL(urlOf(lines, 'GITHUB_EMPTY_URL')).port
    check('the two github instances took different ports', a !== b, `${a} vs ${b}`)

    // And they are different WORLDS, not one store answering twice.
    eq('the cli-seeded instance has its repo', await repoNames(urlOf(lines, 'GITHUB_URL')), [
      'repo-cli',
    ])
    eq('the empty-seeded instance has none', await repoNames(urlOf(lines, 'GITHUB_EMPTY_URL')), [])

    // A token override is what keeps the second instance from overwriting the
    // first's environment variable.
    check('the token override renamed the line', lines.has('GITHUB_EMPTY_URL'), 'present')

    // A non-HTTP arm comes up under the launcher exactly as under main.ts.
    const imap = urlOf(lines, 'MAIL_IMAP_URL').replace('imap://', '')
    const smtp = urlOf(lines, 'MAIL_SMTP_URL').replace('smtp://', '')
    check('the IMAP arm is listening', await reachable(imap), imap)
    check('the SMTP arm is listening', await reachable(smtp), smtp)

    // Closing one instance must not close another's socket.
    const survivor = urlOf(lines, 'GITHUB_URL')
    const empty = started.find((i) => i.announces.some((x) => x.token === 'GITHUB_EMPTY_URL'))
    if (empty === undefined) throw new Error('no github-empty instance')
    await empty.close()
    eq('closing one leaves the others serving', await repoNames(survivor), ['repo-cli'])
    started.splice(started.indexOf(empty), 1)
  } finally {
    for (const inst of started) await inst.close()
  }
  check(
    'every socket closed on teardown',
    !(await reachable(urlOf(lines, 'MAIL_IMAP_URL').replace('imap://', ''))),
    'refused',
  )
}

// A bad config has to fail at launch. Reading a typo'd sim name as "skip it"
// would announce a healthy launcher missing a service, and the first symptom
// would be a battery failing to connect twenty minutes later.
async function refusals(): Promise<void> {
  const cases: Array<[string, Record<string, JsonValue>]> = [
    ['an unknown sim name is refused', { nope: {} }],
    ['a misspelled `sim` is refused', { alias: { sim: 'githbu' } }],
    ['a non-object entry is refused', { github: 'cli' as unknown as JsonValue }],
    ['a non-integer port is refused', { github: { port: 'ten' } }],
    ['an out-of-range port is refused', { github: { port: 99999 } }],
    ['a bad arm port is refused', { mail: { imapPort: -1 } }],
    ['a config naming no sims is refused', { _note: 'prose only' }],
    ['an unknown W&B fixture is refused', { wandb: { fixture: 'missing' } }],
    ['a W&B fixture path is refused', { wandb: { fixture: '../v1' } }],
  ]
  for (const [name, cfg] of cases) {
    let threw = ''
    try {
      const started = await launch(cfg)
      for (const inst of started) await inst.close()
    } catch (e) {
      threw = e instanceof Error ? e.message : String(e)
    }
    check(name, threw !== '', threw.slice(0, 60))
  }
  // Prose in the config is skipped, but ONLY with the underscore marker: the
  // same object with the marker removed has to fail, or the escape hatch is a
  // hole through which any typo walks.
  const noted = await launch({ _comment: ['why this port is pinned'], box: {} })
  check('an underscore key is prose, not a sim', noted.length === 1, String(noted.length))
  for (const inst of noted) await inst.close()
  let unmarked = ''
  try {
    await launch({ comment: ['why this port is pinned'] })
  } catch (e) {
    unmarked = e instanceof Error ? e.message : String(e)
  }
  check('the same key without the marker is refused', unmarked !== '', unmarked.slice(0, 50))

  // A refusal must leave NOTHING running. `mail` is the case that proves it:
  // its HTTP listener starts before the arm port is validated, so a launcher
  // that only rethrew would leak a socket and a SQLite pool here, and the
  // symptom is a selftest that passes every check and then never exits.
  const before = process.getActiveResourcesInfo().length
  try {
    await launch({ mail: { imapPort: -1 } })
  } catch {
    // asserted above; this call is here for the leak check that follows
  }
  // A closed listener and the template push's child process both leave the
  // handle list in the loop's close phase, after their callbacks have run,
  // and a seed on node:sqlite no longer turns the loop before the arm
  // refuses. The count waits for one timer, which runs after that phase. A
  // listener left up would still be counted.
  await new Promise((resolve) => setTimeout(resolve, 0))
  const after = process.getActiveResourcesInfo().length
  check('a refused launch leaves nothing listening', after <= before, `${before} -> ${after}`)
}

async function wandb(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'simworld-launcher-wandb-'))
  const tables = loadFixture('wandb', 'v1', FIXTURES)
  const viewer = tables.viewer?.[0] as Record<string, JsonValue>
  viewer.entity = 'custom-entity'
  writeFixture('wandb', 'custom', root, tables)
  const lines = new Map<string, string>()
  const started: Awaited<ReturnType<typeof launch>> = []
  try {
    started.push(
      ...(await launch(
        {
          wandb: {},
          alternate: {
            sim: 'wandb',
            fixture: 'custom',
            fixtureRoot: root,
            token: 'WANDB_OTHER_URL',
          },
        },
        (a) => lines.set(a.token, a.url),
      )),
    )
    const base = urlOf(lines, 'WANDB_BASE_URL')
    const other = urlOf(lines, 'WANDB_OTHER_URL')
    check('W&B instances use separate ports', base !== other)
    for (const [url, entity] of [
      [base, 'lab'],
      [other, 'custom-entity'],
    ] as const) {
      const response = await fetch(`${url}/graphql`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`api:${API_KEY}`).toString('base64')}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query: '{ viewer { entity } }' }),
      })
      eq('launched W&B serves its selected fixture', (await response.json()) as JsonValue, {
        data: { viewer: { entity } },
      })
    }
    const first = started.shift()
    if (first === undefined) throw new Error('W&B instance missing')
    await first.close()
    check(
      'closing one W&B instance leaves the other listening',
      await reachable(new URL(other).host),
    )
    check('the closed W&B listener is released', !(await reachable(new URL(base).host)))
  } finally {
    for (const instance of started) await instance.close()
    rmSync(root, { recursive: true, force: true })
  }
  check(
    'all W&B listeners close on teardown',
    !(await reachable(new URL(urlOf(lines, 'WANDB_OTHER_URL')).host)),
  )
}

// The registry's completeness is checked against the directory listing, not
// asserted in a comment: a sim added under sims/ and forgotten in the
// registry would be startable on its own but not hostable, and nothing else
// in the repo would say so. The mapping is the directory name with underscores
// as hyphens (hf_hub serves as hf-hub), which is also how the announce token
// is derived, so one rule covers both.
function registryCoversEverySim(): void {
  const root = join(SRC, 'sims')
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(root, d.name, 'sim.ts')))
    .map((d) => d.name.replace(/_/g, '-'))
    .sort()
  const known = knownSims()
  eq('every sims/*/sim.ts is hostable', dirs, known)
}

// A service's README.md states its data format, tables, columns and the
// schema's digest, and is written from the schema, so one that a schema edit
// left behind would document columns the sim no longer takes.
async function readmesAreCurrent(): Promise<void> {
  const stale = (await staleReadmes()).map(({ path }) => path.slice(SRC.length + 1))
  check(
    'every service README.md is what its schema makes it (pnpm run world readme)',
    stale.length === 0,
    stale.join(', '),
  )
}

// The config a consumer hands the launcher (`--config`) has to name sims
// that exist. Checked without starting them, because the point is to catch a
// typo in the file, not to pay eleven startups for it.
function shippedConfig(path: string): void {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, JsonValue>
  const known = new Set(knownSims())
  const names = Object.keys(raw).filter((k) => !k.startsWith('_'))
  const unknown = names.filter((n) => {
    const spec = raw[n]
    const which =
      typeof spec === 'object' &&
      spec !== null &&
      !Array.isArray(spec) &&
      typeof spec.sim === 'string'
        ? spec.sim
        : n
    return !known.has(which)
  })
  check(
    `${path} names only registered sims`,
    unknown.length === 0,
    unknown.join(',') || `${String(names.length)} entries`,
  )
}

// And the process entry point, which is what CI would actually run.
async function spawned(): Promise<void> {
  const cfg = join(tmpdir(), 'simworld-launcher-selftest.json')
  writeFileSync(cfg, JSON.stringify({ box: {}, slack: {} }))
  const child = spawn(TSX, [CLI, 'launch', '--config', cfg, '--fixture-root', FIXTURES], {
    cwd: PACKAGE,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let err = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d: string) => {
    err += d
  })
  try {
    const lines = await new Promise<string[]>((ok, bad) => {
      let out = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (d: string) => {
        out += d
        const got = out.split('\n').filter((l) => l !== '')
        if (got.length >= 2) ok(got)
      })
      child.on('exit', (code) => {
        bad(new Error(`launcher exited ${String(code)} before announcing\n${err}`))
      })
    })
    check('the spawned launcher announced both sims', lines.length === 2, lines.join(' '))
    check(
      'both lines match the announce contract',
      lines.every((l) => ANNOUNCE_RE.test(l)),
      lines.join(' '),
    )
    const box =
      lines
        .find((l) => l.startsWith('BOX_URL='))
        ?.split('=')
        .slice(1)
        .join('=') ?? ''
    const r = await fetch(`${box}/2.0/folders/0`, { headers: { authorization: 'Bearer x' } })
    check('the spawned box sim answers', r.status === 200, String(r.status))
  } finally {
    child.kill('SIGTERM')
  }
}

async function stopOnStdinClose(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'simworld-launcher-stdin-'))
  const cfg = join(dir, 'config.json')
  writeFileSync(cfg, JSON.stringify({ box: {}, slack: {} }))
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', CLI, 'launch', '--config', cfg, '--fixture-root', FIXTURES],
    {
      cwd: PACKAGE,
      env: { ...process.env, SIMWORLD_STOP_WITH_STDIN: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  let err = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d: string) => {
    err += d
  })
  const exited = new Promise<number | null>((ok) => {
    child.on('exit', (code) => {
      ok(code)
    })
  })
  try {
    const lines = await new Promise<string[]>((ok, bad) => {
      let out = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (d: string) => {
        out += d
        const got = out.split('\n').filter((l) => l !== '')
        if (got.length >= 2) ok(got)
      })
      child.on('exit', (code) => {
        bad(new Error(`launcher exited ${String(code)} before announcing\n${err}`))
      })
    })
    const box =
      lines
        .find((l) => l.startsWith('BOX_URL='))
        ?.split('=')
        .slice(1)
        .join('=') ?? ''
    const r = await fetch(`${box}/2.0/folders/0`, { headers: { authorization: 'Bearer x' } })
    check('the stdin-watched launcher answers before EOF', r.status === 200, String(r.status))
    child.stdin.end()
    const code = await Promise.race([
      exited,
      new Promise<'timeout'>((ok) => {
        setTimeout(() => {
          ok('timeout')
        }, 10_000).unref()
      }),
    ])
    check('closing stdin stops the launcher cleanly', code === 0, String(code))
    check(
      'closing stdin releases the launched listeners',
      !(await reachable(new URL(box).host)),
      'refused',
    )
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    rmSync(dir, { recursive: true, force: true })
  }
}

async function stopDuringStartup(): Promise<void> {
  const stalled = new AbortController()
  const hung = new Promise<string>(() => {})
  const raced = raceAbort(hung, stalled.signal)
  stalled.abort()
  let aborted = false
  try {
    await raced
  } catch (err) {
    aborted = err instanceof LaunchAbortedError
  }
  check('raceAbort rejects a stalled startup immediately on abort', aborted)

  const lateAc = new AbortController()
  let resolveLate: ((value: { closed: boolean }) => void) | undefined
  const lateWork = new Promise<{ closed: boolean }>((ok) => {
    resolveLate = ok
  })
  const lateItem = { closed: false }
  const lateRaced = raceAbort(lateWork, lateAc.signal, (item) => {
    item.closed = true
  })
  lateAc.abort()
  await lateRaced.catch(() => {})
  resolveLate?.(lateItem)
  await new Promise((ok) => setTimeout(ok, 0))
  check('raceAbort cleans up a late-resolving instance after abort', lateItem.closed)

  const dir = mkdtempSync(join(tmpdir(), 'simworld-launcher-startup-'))
  const cfg = join(dir, 'config.json')
  const gate = join(dir, 'gate.mjs')
  const gateFile = join(dir, 'blocked')
  writeFileSync(cfg, JSON.stringify({ box: {}, slack: {} }))
  writeFileSync(
    gate,
    [
      "import { writeFileSync } from 'node:fs'",
      "import http from 'node:http'",
      'const origListen = http.Server.prototype.listen',
      'let calls = 0',
      'http.Server.prototype.listen = function (...args) {',
      '  calls += 1',
      '  if (calls === 2) {',
      '    if (process.env.SIMWORLD_STARTUP_GATE) {',
      "      writeFileSync(process.env.SIMWORLD_STARTUP_GATE, 'blocked')",
      '    }',
      '    return this',
      '  }',
      '  return origListen.apply(this, args)',
      '}',
      '',
    ].join('\n'),
  )
  const child = spawn(
    process.execPath,
    [
      '--import',
      pathToFileURL(gate).href,
      '--import',
      'tsx',
      CLI,
      'launch',
      '--config',
      cfg,
      '--fixture-root',
      FIXTURES,
    ],
    {
      cwd: PACKAGE,
      env: {
        ...process.env,
        SIMWORLD_STOP_WITH_STDIN: '1',
        SIMWORLD_STARTUP_GATE: gateFile,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  let err = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d: string) => {
    err += d
  })
  const exited = new Promise<number | null>((ok) => {
    child.on('exit', (code) => {
      ok(code)
    })
  })
  try {
    let out = ''
    const first = await new Promise<string>((ok, bad) => {
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (d: string) => {
        out += d
        const line = out.split('\n').find((l) => l.startsWith('BOX_URL='))
        if (line !== undefined) ok(line)
      })
      child.on('exit', (code) => {
        bad(new Error(`launcher exited ${String(code)} before first announce\n${err}`))
      })
    })
    const gateDeadline = Date.now() + 10_000
    while (!existsSync(gateFile) && Date.now() < gateDeadline) {
      await new Promise((ok) => setTimeout(ok, 20))
    }
    check('second service reached the startup gate', existsSync(gateFile))
    const box = first.split('=').slice(1).join('=')
    const r = await fetch(`${box}/2.0/folders/0`, { headers: { authorization: 'Bearer x' } })
    await r.body?.cancel()
    check('first launched sim answers while second is blocked', r.status === 200, String(r.status))
    check('second service has not announced before EOF', !out.includes('SLACK_URL='))
    child.stdin.end()
    const code = await Promise.race([
      exited,
      new Promise<'timeout'>((ok) => {
        setTimeout(() => {
          ok('timeout')
        }, 10_000).unref()
      }),
    ])
    check('closing stdin during blocked startup stops launcher cleanly', code === 0, String(code))
    check('second service stayed blocked through shutdown', !out.includes('SLACK_URL='))
    check(
      'closing stdin during blocked startup releases first listener',
      !(await reachable(new URL(box).host)),
      'refused',
    )
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    rmSync(dir, { recursive: true, force: true })
  }
}

// A config naming no sim at all is a launcher that would announce nothing and
// sit there, which reads as a hang rather than a mistake, so it is refused
// outright instead of started as a healthy empty fleet.
async function empty(): Promise<void> {
  let threw = ''
  try {
    await launch({})
  } catch (e) {
    threw = e instanceof Error ? e.message : String(e)
  }
  check('an empty config is refused', threw !== '', threw.slice(0, 60))
}

await inProcess()
await wandb()
await refusals()
await empty()
// `--config <path>` names the config to check, as CI names its own.
const shipped = process.argv.indexOf('--config')
if (shipped !== -1) shippedConfig(process.argv[shipped + 1] ?? '')
registryCoversEverySim()
await readmesAreCurrent()
await spawned()
await stopOnStdinClose()
await stopDuringStartup()
process.stdout.write(`launcher selftest: ${String(checks)} checks passed\n`)
