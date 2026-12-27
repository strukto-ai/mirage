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

import { MountMode, RAMVFS, type NamespaceStore } from '@struktoai/mirage-core'
import { WorkspaceHeldError } from '@struktoai/mirage-core/execution/errors'
import { DEFAULT_PROCESS_PERMISSIONS } from '@struktoai/mirage-core/execution/process/config'
import { seedVar } from '@struktoai/mirage-core/workspace/session/state'
import { RedisWorkspaceStateStore, S3WorkspaceStateStore, Workspace } from '@struktoai/mirage-node'

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379/0'
const STORE_BACKEND = process.env.STORE_BACKEND ?? 'redis'
const S3_ENDPOINT = process.env.STORE_S3_ENDPOINT ?? 'http://localhost:9000'
const S3_BUCKET = process.env.STORE_S3_BUCKET ?? 'mirage-state'
const WORKSPACE_ID = 'xstore'
const MARKER = 'xstore-history-marker'
const JOBS_WORKSPACE_ID = 'xjobs'
const JOBS_SESSION = 's'

// The store under test: redis for every plane, or (STORE_BACKEND=s3) the
// sessions+meta group riding S3 as the workspace group override.
function makeStateStore(prefix: string): RedisWorkspaceStateStore {
  if (STORE_BACKEND === 's3') {
    const s3 = new S3WorkspaceStateStore({
      bucket: S3_BUCKET,
      region: 'us-east-1',
      endpoint: S3_ENDPOINT,
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'minio',
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'minio123',
      forcePathStyle: true,
      keyPrefix: prefix,
    })
    return new RedisWorkspaceStateStore({ url: REDIS_URL, keyPrefix: prefix, sessions: s3 })
  }
  return new RedisWorkspaceStateStore({ url: REDIS_URL, keyPrefix: prefix })
}

let fail = 0

function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    console.log(`  OK   ${name}`)
  } else {
    console.log(`  FAIL ${name} ${detail}`)
    fail = 1
  }
}

function makeWorkspace(prefix: string): { ws: Workspace; store: RedisWorkspaceStateStore } {
  const store = makeStateStore(prefix)
  const ws = new Workspace(
    { '/data': new RAMVFS() },
    { mode: MountMode.EXEC, workspaceId: WORKSPACE_ID, store },
  )
  return { ws, store }
}

// Populate all four planes: observer (history), namespace (symlink),
// sessions (narrowed grant), and the workspace metadata record.
async function write(prefix: string): Promise<void> {
  const { ws, store } = makeWorkspace(prefix)
  const marker = await ws.shell(`echo ${MARKER}`)
  check('ts write: marker command', marker.exitCode === 0)
  const seed = await ws.shell('tee /data/f.txt', {
    stdin: new TextEncoder().encode('shared-bytes\n'),
  })
  check('ts write: seed file', seed.exitCode === 0)
  const link = await ws.shell('ln -s /data/f.txt /data/l.txt')
  check('ts write: symlink', link.exitCode === 0)
  ws.createSession('narrow', { mounts: { '/data': 'read' } })
  const shared = ws.createSession('shared')
  seedVar(shared, 'ORIGIN', 'ts')
  for (const sessionId of [ws.defaultSessionId, 'shared']) {
    const result = await ws.shell('cloud_fn() { echo "cloud:$1"; }; readonly -f cloud_fn', {
      sessionId,
    })
    check(`ts write: portable function in ${sessionId}`, result.exitCode === 0)
  }
  await ws.flushSessions()
  check(
    'ts write: shared session at generation 1',
    shared.generation === 1,
    `got ${String(shared.generation)}`,
  )
  await ws.close()
  await store.close()
}

// Attach with only the store config + workspace id and verify every plane
// written by the other language.
async function read(prefix: string): Promise<void> {
  const probe = makeStateStore(prefix)
  const meta = await probe.loadMeta(WORKSPACE_ID)
  check('ts read: meta record found', meta !== null)
  check(
    'ts read: meta carries a CAS generation',
    meta !== null && Number(meta.generation ?? 0) >= 1,
    JSON.stringify(meta),
  )
  const pointer = meta?.default_session_id
  const UUID7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  check(
    'ts read: default session id is uuid7',
    typeof pointer === 'string' && UUID7_RE.test(pointer),
    `got ${JSON.stringify(meta)}`,
  )
  await probe.close()

  const { ws, store } = makeWorkspace(prefix)
  await ws.ensureSessionsLoaded()
  check(
    "ts read: adopted writer's default session",
    ws.defaultSessionId === pointer,
    `got ${ws.defaultSessionId} want ${String(pointer)}`,
  )
  for (const sessionId of [ws.defaultSessionId, 'shared']) {
    const result = await ws.shell('cloud_fn restored', { sessionId })
    check(
      `ts read: foreign function runs in ${sessionId}`,
      result.exitCode === 0 && result.stdoutText === 'cloud:restored\n',
    )
    const refused = await ws.shell('unset -f cloud_fn', { sessionId })
    check(
      `ts read: function stays readonly in ${sessionId}`,
      refused.exitCode === 1 && refused.stderrText.includes('readonly function'),
    )
  }
  const history = await ws.shell('history')
  check('ts read: history has marker', history.stdoutText.includes(MARKER), history.stdoutText)
  const target = await ws.shell('readlink /data/l.txt')
  check('ts read: symlink target', target.stdoutText.trim() === '/data/f.txt', target.stdoutText)
  await ws.ensureSessionsLoaded()
  const session = ws.getSession('narrow')
  check(
    'ts read: session grant narrowed',
    session.mountModes !== null && session.mountModes.get('/data') === MountMode.READ,
  )
  check(
    'ts read: generation survived the wire',
    session.generation >= 1,
    `got ${String(session.generation)}`,
  )
  const denied = await ws.shell('echo blocked > /data/x.txt', { sessionId: 'narrow' })
  check('ts read: narrowed write denied', denied.exitCode !== 0)

  // CAS against the record the other language wrote: the Lua compare
  // must parse its JSON bytes.
  const shared = ws.getSession('shared')
  const base = shared.generation
  check(
    'ts read: shared session hydrated',
    shared.env.ORIGIN === 'py' && base >= 1,
    `got env=${JSON.stringify(shared.env)} generation=${String(base)}`,
  )
  seedVar(shared, 'REPLY', 'ts')
  await ws.flushSessions()
  const sessStore = store.sessions(WORKSPACE_ID)
  const bumped = (await sessStore.load()).get('shared')
  check(
    'ts read: flush CAS-bumped the foreign record',
    bumped?.generation === base + 1,
    JSON.stringify(bumped),
  )
  check(
    'ts read: stale casSet rejected',
    (await sessStore.casSet('shared', { ...(bumped ?? {}) }, base)) === false,
  )
  // A third writer advances the record behind our back; the next flush
  // must adopt its generation and land serialized on top.
  await sessStore.set('shared', { ...(bumped ?? {}), generation: base + 5 })
  seedVar(shared, 'AGAIN', 'ts')
  await ws.flushSessions()
  const final = (await sessStore.load()).get('shared')
  const finalEnv = (final?.env ?? {}) as Record<string, string>
  check(
    'ts read: conflict adopted and serialized',
    final?.generation === base + 6 && finalEnv.AGAIN === 'ts',
    JSON.stringify(final),
  )
  await ws.close()
  await store.close()
}

// Read-modify-CAS this worker's counter, retrying until it lands.
async function casIncrement(sess: NamespaceStore, worker: string, rounds: number): Promise<void> {
  for (let round = 0; round < rounds; round++) {
    let landed = false
    for (let attempt = 0; attempt < 500 && !landed; attempt++) {
      const record = (await sess.load()).get('hot') ?? { session_id: 'hot', env: {} }
      const env = { ...((record.env ?? {}) as Record<string, string>) }
      env[worker] = String(Number(env[worker] ?? '0') + 1)
      const expected = Number(record.generation ?? 0)
      landed = await sess.casSet('hot', { ...record, env, generation: expected + 1 }, expected)
    }
    if (!landed) throw new Error(`${worker}: cas retry budget exhausted`)
  }
}

// Race the other language's hammer process on one shared record.
// Announce with one increment, wait until the peer's counter shows up
// (so both main loops genuinely overlap), then run the rest.
async function hammer(prefix: string, rounds: number): Promise<void> {
  const store = makeStateStore(prefix)
  const sess = store.sessions(WORKSPACE_ID)
  await casIncrement(sess, 'ts', 1)
  let peerSeen = false
  for (let attempt = 0; attempt < 300 && !peerSeen; attempt++) {
    const env = ((await sess.load()).get('hot')?.env ?? {}) as Record<string, string>
    peerSeen = env.py !== undefined
    if (!peerSeen) await new Promise((resolve) => setTimeout(resolve, 50))
  }
  if (!peerSeen) throw new Error('ts hammer: peer never showed up')
  await casIncrement(sess, 'ts', rounds - 1)
  console.log(`  OK   ts hammer: ${String(rounds)} increments landed`)
  await store.close()
}

// Both hammers done: no increment may be lost.
async function casVerify(prefix: string, rounds: number): Promise<void> {
  const store = makeStateStore(prefix)
  const sess = store.sessions(WORKSPACE_ID)
  const final = (await sess.load()).get('hot')
  const env = (final?.env ?? {}) as Record<string, string>
  check(
    'ts verify: concurrent hammers lost no updates',
    final?.generation === 2 * rounds && env.py === String(rounds) && env.ts === String(rounds),
    JSON.stringify(final),
  )
  await store.close()
}

function makeJobsWorkspace(prefix: string): { ws: Workspace; store: RedisWorkspaceStateStore } {
  const store = makeStateStore(prefix)
  const ws = new Workspace(
    { '/data': new RAMVFS() },
    { mode: MountMode.EXEC, workspaceId: JOBS_WORKSPACE_ID, sessionId: JOBS_SESSION, store },
  )
  return { ws, store }
}

// Poll `probe` for up to 20 s; whether it ever answered true.
async function until(probe: () => Promise<boolean>): Promise<boolean> {
  for (let i = 0; i < 400; i++) {
    if (await probe()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}

/**
 * Hold the workspace while the other language's peer finds the job it runs
 * in the store, is refused a line, and stops the job by its pid; then give
 * the workspace up for the peer to run.
 */
async function leaseOwn(prefix: string): Promise<void> {
  const { ws, store } = makeJobsWorkspace(prefix)
  const sleep = await ws.shell('sleep 30 &', { sessionId: JOBS_SESSION })
  check('ts own: sleep started', sleep.exitCode === 0)
  const job = ws.jobTable.get(1, JOBS_SESSION)
  check('ts own: the job is listed here', job !== null)
  await Promise.race([
    job?.process?.join(),
    new Promise((resolve) => setTimeout(resolve, 20_000).unref()),
  ])
  check(
    "ts own: the peer's stop ended the job by TERM",
    job?.exitCode === 143 && job.signal === 15,
    `got ${String(job?.exitCode)} ${String(job?.signal)}`,
  )
  await ws.close()
  await store.close()
}

/**
 * Find the job the other language's owner runs through the store, be
 * refused a line while the owner holds the workspace, stop the job by its
 * pid, and run the workspace once the owner gave it up, numbering pids past
 * the owner's.
 */
async function leasePeer(prefix: string): Promise<void> {
  const { ws, store } = makeJobsWorkspace(prefix)
  let found: number[] = []
  const listed = async (): Promise<boolean> => {
    const remote = await ws.jobTable.remoteProcesses()
    found = Object.values(remote).flatMap((records) =>
      Object.entries(records)
        .filter(([, record]) => record.command === 'sleep 30')
        .map(([pid]) => Number(pid)),
    )
    return found.length === 1
  }
  check("ts peer: the owner's job is listed", await until(listed))
  const pid = found[0] ?? 0
  const refused = await ws.shell('true', { sessionId: JOBS_SESSION }).then(
    () => null,
    (err: unknown) => err,
  )
  check(
    'ts peer: a line is refused, naming the owner',
    refused instanceof WorkspaceHeldError && refused.holder !== ws.jobTable.daemon,
    String(refused),
  )
  const stopped = await ws.jobTable.signalRemote(
    pid,
    15,
    JOBS_SESSION,
    () => DEFAULT_PROCESS_PERMISSIONS,
  )
  check("ts peer: the stop reached the owner's job", stopped)
  let ran = ''
  const runs = async (): Promise<boolean> => {
    try {
      ran = (await ws.shell('sleep 0 & echo $!; wait', { sessionId: JOBS_SESSION })).stdoutText
      return true
    } catch (err) {
      if (err instanceof WorkspaceHeldError) return false
      throw err
    }
  }
  check('ts peer: the workspace runs here once given up', await until(runs))
  check(
    "ts peer: its pids continue past the owner's",
    Number(ran.trim()) > pid,
    JSON.stringify(ran),
  )
  await ws.close()
  await store.close()
}

async function main(): Promise<void> {
  const [, , role, prefix, count] = process.argv
  if (!role || !prefix) throw new Error('expected a role and a store prefix')
  if (role === 'write') await write(prefix)
  else if (role === 'read') await read(prefix)
  else if (role === 'hammer' || role === 'cas-verify') {
    const rounds = count && /^[0-9]+$/.test(count) ? Number(count) : 0
    if (!Number.isSafeInteger(rounds) || rounds < 1)
      throw new Error('expected a positive round count')
    if (role === 'hammer') await hammer(prefix, rounds)
    else await casVerify(prefix, rounds)
  } else if (role === 'lease-own') await leaseOwn(prefix)
  else if (role === 'lease-peer') await leasePeer(prefix)
  else throw new Error(`unknown role: ${role}`)
  if (fail !== 0) process.exit(1)
}

await main()
