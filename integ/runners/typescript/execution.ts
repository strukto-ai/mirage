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

import { Outcome, Scope } from '@struktoai/mirage-core/policy/index'
import { SessionProfile } from '@struktoai/mirage-core/policy/profile'
import { rstripSlash } from '@struktoai/mirage-core/utils/slash'
import type { FaultReport } from '../../../world/typescript/src/engine/fault.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder('utf-8', { ignoreBOM: true })

export interface RequestExpectation {
  method: string
  path: string
  query?: Record<string, string>
  operation?: string | null
  variables?: unknown
}

export type RequestProbe = (
  base: string | undefined,
  expected: RequestExpectation[],
  run: () => Promise<ExecResult>,
) => Promise<[ExecResult, string[]]>

export interface Expect {
  requests?: RequestExpectation[]
  exit: number
  stdout: string
  stderr: string
  // The stat line the case's `check` must produce, asserted alongside stdout
  // rather than in place of it.
  check?: string
  elapsed?: { min: number; max: number }
  // MiB the process's peak RSS rises over the command, which runs only on Linux under --expose-gc.
  rss?: { min: number; max: number }
}

/** Reads the process's RSS around a case: a baseline in bytes, then the peak since it. */
export interface RssProbe {
  baseline(id: string): number
  peak(id: string): number
}

export interface StatCheck {
  read_paths?: boolean
  stat?: string
  fields?: string[]
  read?: string
  offset?: number
  size?: number | null
  stream?: boolean
  max_chunk_size?: number
  take_bytes?: number
}

export interface Case {
  session_profiles?: Record<string, unknown>
  documents?: { kind: 'vfs' | 'skill'; path: string; session?: string }[]
  id: string
  seq?: number
  targets: string[]
  command: string
  flags?: string[]
  check?: StatCheck
  clear_cache?: boolean
  // A scenario selector, not a config value: a case names the read policy
  // its two workspaces run under. `ttl` rides beside it because `bounded`
  // takes a bound.
  read?: 'fresh' | 'bounded'
  ttl?: number
  mount_read?: Record<string, 'fresh' | 'bounded'>
  // The write policy both workspaces of a scenario run under.
  write?: string
  session?: string
  // The host's answer to every approval waiting on the workspace, given
  // before the command runs: `allow_once`, `allow_session` or `deny`.
  // How a case exercises the ask arm, since the battery has no host of
  // its own.
  answer?: 'allow_once' | 'allow_session' | 'deny'
  // Why this case's verdict is out of reach of `ws.explain`, which reads
  // the command plane and the line as typed: a runtime-expanded glob, a
  // refusal from the dispatcher below the gate, a function the same line
  // defines. Named rather than silently omitted.
  explain_blind?: string
  // Run the dry run on this case even on a target whose documents carry no
  // reason, for a session the case declares with `session_profiles`.
  explain?: boolean
  scenario?: ScenarioStep[]
  // Fault plans armed on the target's fake for the length of the
  // command, in the shape its /_world/faults reads; every plan must be spent.
  faults?: Record<string, unknown>[]
  // Per-mount caps, on a workspace opened for this case alone, and the door
  // they come through: `open` caps the mounts as it is built, `load` loads a
  // snapshot with capped override mounts.
  mount_capacity?: Record<string, number | string>
  capacity_door?: 'open' | 'load'
  expect: Expect
  _source?: string
}

export interface CaseFile {
  targets?: string[]
  cases: (Omit<Case, 'targets'> & { targets?: string[] })[]
}

export function casesOf(file: CaseFile): Case[] {
  return file.cases.map((c) => ({ targets: file.targets ?? [], ...c }))
}

export type ScenarioStep =
  | {
      mutate:
        | { path: string; content: string; delete?: false }
        | { path: string; delete: true }
        | { command: string }
    }
  | { command: string; session?: string }

export interface ExplainedNode {
  readonly children: readonly ExplainedNode[]
  readonly command?: string
  readonly exitCode?: number
  readonly stderr?: string
}

export interface ExplainedLine {
  readonly exitCode: number
  readonly stderr: string
  readonly node: ExplainedNode
}

export interface ExecResult {
  stdout: Uint8Array
  stderr: Uint8Array
  exitCode: number
}

export interface HarnessStat {
  mode: number | null
  uid: number | string | null
  gid: number | string | null
  modified: string | null
}

export interface ExecWorkspace {
  vfs: { records: readonly { op: string; path: string }[] }
  shell(cmd: string, opts?: { stdin?: Uint8Array; sessionId?: string }): Promise<ExecResult>
  dispatch(
    name: string,
    path: string,
    args?: readonly unknown[],
    kwargs?: Record<string, unknown>,
  ): Promise<unknown>
  cache: { clear(): Promise<void> }
  mounts(): readonly { indexStore: { clear(): Promise<void> } }[]
  ensureSessionsLoaded(): Promise<void>
  createSession(
    sessionId: string,
    options: { profile?: string | SessionProfile; permissions?: SessionProfile },
  ): unknown
  listSessions(): readonly { sessionId: string }[]
  setSessionProfile(sessionId: string, profile: SessionProfile): Promise<unknown>
  vfsMd(path?: string, options?: { sessionId?: string }): Promise<string>
  skillMd(path?: string, options?: { sessionId?: string }): Promise<string>
  env: Record<string, string>
  decisions: {
    pending(): readonly { id: string }[]
    answer(id: string, outcome: Outcome, scope?: Scope): Promise<void>
  }
  explain(line: string, sessionId?: string): Promise<ExplainedLine>
  close(): Promise<void>
}

function checkField(st: HarnessStat, name: string): string {
  let value: string
  if (name === 'mode') {
    value = st.mode !== null ? st.mode.toString(8) : '-'
  } else if (name === 'uid') {
    value = st.uid !== null ? String(st.uid) : '-'
  } else if (name === 'gid') {
    value = st.gid !== null ? String(st.gid) : '-'
  } else {
    // First 19 chars ("2026-01-02T15:30:00") so the Z vs +00:00 suffix
    // never reaches the comparison.
    value = st.modified !== null && st.modified !== '' ? st.modified.slice(0, 19) : '-'
  }
  return `${name}=${value}`
}

/**
 * The probe a case runs beside its command, as one printable line.
 *
 * Two forms. `stat` names a path and the FileStat fields to print. `read`
 * names a path and a byte window, and prints what that window returned: no
 * shell command asks for one, because commands read whole files, so the
 * ranged read op is only reachable through the dispatcher FUSE and `ws.vfs`
 * use. `read` with `stream` reads the stored bytes as the dispatcher streams
 * them and fails when they come back whole. `max_chunk_size` bounds each
 * chunk; `take_bytes` closes a read after its prefix to exercise partial
 * consumption.
 */
export async function statCheck(ws: ExecWorkspace, check: StatCheck): Promise<string> {
  if (check.read !== undefined && check.stream === true) {
    const stream = await ws.dispatch('read', check.read, [], { stream: true, filetype: null })
    if (stream instanceof Uint8Array) throw new Error(`${check.read}: the read was not streamed`)
    const decoder = new TextDecoder()
    let text = ''
    let remaining = check.take_bytes
    for await (const chunk of stream as AsyncIterable<Uint8Array>) {
      if (chunk.byteLength > (check.max_chunk_size ?? Infinity)) {
        throw new Error('stream exceeded max_chunk_size')
      }
      const part = remaining === undefined ? chunk : chunk.subarray(0, remaining)
      text += decoder.decode(part, { stream: true })
      if (remaining !== undefined) {
        remaining -= part.byteLength
        if (remaining === 0) break
      }
    }
    return text + decoder.decode()
  }
  if (check.read !== undefined) {
    const data = (await ws.dispatch('read', check.read, [], {
      offset: check.offset ?? 0,
      size: check.size ?? null,
    })) as Uint8Array
    return new TextDecoder().decode(data)
  }
  let st: HarnessStat
  try {
    st = (await ws.dispatch('stat', check.stat ?? '')) as HarnessStat
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') return 'absent\n'
    throw err
  }
  return (check.fields ?? []).map((name) => checkField(st, name)).join(' ') + '\n'
}

/**
 * Substitute {mount} in a case with a target's primary mount path.
 *
 * Lets one case assert a behavior that every backend shares while each target
 * keeps its own mount path. Cases without the token are returned untouched, so
 * this is inert for the existing suite.
 */
// {mount} lets one case assert a behavior every backend shares while each
// target keeps its own mount path. {http} carries the fixture HTTP server's
// base URL, which is only known once the server has bound a port, and
// {http_host} its host and port, which a session profile's network routes
// name.
export function bindMount(c: Case, mountPath: string): Case {
  // A browser page has no `process`; only a node run serves {http}.
  const http = typeof process === 'undefined' ? '' : (process.env.HTTP_ENDPOINT ?? '')
  const tokens: ReadonlyArray<readonly [string, string]> = [
    ['{mount}', rstripSlash(mountPath)],
    ['{http_host}', http === '' ? '' : new URL(http).host],
    ['{http}', http],
  ]
  const subst = (text: string): string =>
    tokens.reduce((acc, [token, value]) => acc.split(token).join(value), text)
  const profiles = c.session_profiles === undefined ? undefined : JSON.stringify(c.session_profiles)
  const present = tokens.some(
    ([token]) =>
      profiles?.includes(token) === true ||
      c.command?.includes(token) === true ||
      c.expect.stdout.includes(token) ||
      c.expect.stderr.includes(token) ||
      c.check?.stat?.includes(token) === true ||
      c.check?.read?.includes(token) === true ||
      c.expect.check?.includes(token) === true,
  )
  if (!present) return c
  const check =
    c.check === undefined
      ? undefined
      : {
          ...c.check,
          ...(c.check.stat !== undefined ? { stat: subst(c.check.stat) } : {}),
          ...(c.check.read !== undefined ? { read: subst(c.check.read) } : {}),
        }
  return {
    ...c,
    ...(profiles !== undefined
      ? { session_profiles: JSON.parse(subst(profiles)) as Record<string, unknown> }
      : {}),
    ...(c.command !== undefined ? { command: subst(c.command) } : {}),
    ...(check !== undefined ? { check } : {}),
    expect: {
      ...c.expect,
      stdout: subst(c.expect.stdout),
      stderr: subst(c.expect.stderr),
      ...(c.expect.check !== undefined ? { check: subst(c.expect.check) } : {}),
    },
  }
}

/**
 * Run one case and return what it produced.
 *
 * The post-condition a case declares under `check` is returned beside stdout
 * rather than in place of it, so a case can pin both what the command printed
 * and what it left behind.
 */
/**
 * What each of the battery's words answers with. DENY is ONCE because a
 * refusal answers the one retry it was given for; a session-wide deny
 * would be a rule, which is the document's job and not a host's.
 */
const ANSWERS = new Map<string, readonly [Outcome, Scope]>([
  ['allow_once', [Outcome.ALLOW, Scope.ONCE]],
  ['allow_session', [Outcome.ALLOW, Scope.SESSION]],
  ['deny', [Outcome.DENY, Scope.ONCE]],
])

/**
 * The host's side of the ask arm: answer every approval waiting on the
 * workspace the way the case says, so the command that follows finds
 * the answer (or the refusal) the way an agent's retry would.
 *
 * The word is looked up before anything is answered, so a case that
 * misspells one fails loudly here. The literal union on `Case` is a
 * compile-time promise about a value that arrives from JSON, so it does
 * not reach this far on its own; without the lookup every word that was
 * not `allow_once` fell through to a session-wide allow, and a typo
 * passed the case while testing the most permissive answer there is.
 */
async function answerDecisions(ws: ExecWorkspace, answer: string): Promise<void> {
  const pair = ANSWERS.get(answer)
  if (pair === undefined) {
    throw new Error(`case answer must be one of ${[...ANSWERS.keys()].join(', ')}, got ${answer}`)
  }
  const [outcome, scope] = pair
  for (const record of ws.decisions.pending()) {
    await ws.decisions.answer(record.id, outcome, scope)
  }
}

/**
 * Every reason a document's rules can speak with.
 *
 * These are what a refusal the policy layer wrote looks like on the wire,
 * and they are distinctive enough ("sealed until review") to tell one
 * apart from an ordinary command failure, which is what `explainNotes`
 * needs to check the direction a prediction cannot check on its own.
 */
export function ruleReasons(doc: unknown): string[] {
  const found = new Set<string>()
  const stack: unknown[] = [doc]
  while (stack.length > 0) {
    const node = stack.pop()
    if (Array.isArray(node)) {
      stack.push(...node)
    } else if (node !== null && typeof node === 'object') {
      const rec = node as Record<string, unknown>
      if (typeof rec['reason'] === 'string') found.add(rec['reason'])
      stack.push(...Object.values(rec))
    }
  }
  return [...found].sort()
}

/**
 * What `explain` says would refuse this line, null when it says the line
 * runs. A rule's refusal is the line's: the first one holds the whole
 * line before any of it runs. Any other refusal fails only its own
 * command and the line goes on (`tar` refused on a mount root, then
 * `echo after`), so it is the line's only when that command is the line.
 */
async function predictedRefusal(ws: ExecWorkspace, c: Case): Promise<[number, string] | null> {
  const said = await ws.explain(c.command, c.session ?? '')
  if (said.exitCode !== 0) return [said.exitCode, said.stderr]
  const commands = commandsOf(said.node)
  const [only] = commands
  if (commands.length === 1 && only?.exitCode !== undefined && only.exitCode !== 0) {
    return [only.exitCode, only.stderr ?? '']
  }
  return null
}

/** Every command under a node of an explained line, in source order. */
function commandsOf(node: ExplainedNode): ExplainedNode[] {
  const mine = node.command === undefined ? [] : [node]
  return [...mine, ...node.children.flatMap(commandsOf)]
}

/**
 * Where the dry run and the run disagreed, empty when they agree.
 *
 * Two properties, checked against every policy case rather than only
 * the unit tests, because each is a promise the whole surface makes and
 * neither is visible in a golden.
 *
 * A dry run must record no question, or a host fields requests for lines
 * nobody typed. A refusal it predicts must be the refusal that arrives.
 *
 * The predicted message is looked for on either stream because the line's
 * own redirections still apply to the run and not to the prediction:
 * `rm /denied 2>&1` is refused on stdout.
 */
export function explainNotes(
  predicted: [number, string] | null,
  recorded: number,
  exitCode: number,
  out: string,
  err: string,
): string[] {
  const notes: string[] = []
  if (recorded !== 0) {
    notes.push(`explain: recorded ${recorded} question(s), must record none`)
  }
  if (predicted === null) return notes
  const [code, text] = predicted
  if (code !== exitCode) notes.push(`explain: predicted exit ${code}, run exited ${exitCode}`)
  if (text !== '' && !err.includes(text) && !out.includes(text)) {
    notes.push(
      `explain: predicted stderr ${JSON.stringify(text)}, run wrote ${JSON.stringify(err)}`,
    )
  }
  return notes
}

/**
 * Name each stream whose bytes are not UTF-8. The battery compares a
 * replacing decode, which reads a raw byte as U+FFFD, so a host that printed
 * the byte and one that printed U+FFFD would pass alike. A case whose output
 * is not text pins its bytes through `od -An -tx1` instead.
 */
export function undecodable(streams: Record<string, Uint8Array>): string[] {
  return Object.entries(streams)
    .filter(([, raw]) => {
      const back = ENC.encode(DEC.decode(raw))
      return back.length !== raw.length || back.some((b, i) => b !== raw[i])
    })
    .map(([name]) => `${name}: not UTF-8; pin the bytes with od -An -tx1`)
}

/** Keep the simulator's run prefix and tenant selector. */
export function worldUrl(base: string, control: 'faults' | 'requests'): string {
  const url = new URL(base)
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/_world/${control}`
  return url.toString()
}

/** Arm a case's fault plans on its target's fake, scoped to this run. */
async function armFaults(base: string, plans: Record<string, unknown>[]): Promise<void> {
  const r = await fetch(worldUrl(base, 'faults'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ plans }),
  })
  if (r.status !== 200) throw new Error(`fault plans refused: ${await r.text()}`)
}

/**
 * Disarm every plan on the fake, naming each one that went unspent. A plan
 * that served fewer requests than it was armed for means the command never
 * made the call the case meant to fault, and an output that matches anyway
 * proves nothing about the fault.
 */
async function disarmFaults(base: string): Promise<string[]> {
  const r = await fetch(worldUrl(base, 'faults'), { method: 'DELETE' })
  if (!r.ok) throw new Error(`fault plans not disarmed: ${String(r.status)}`)
  const { plans } = (await r.json()) as { plans: FaultReport[] }
  return plans
    .filter((p) => p.served !== p.times)
    .map((p) => `faults: ${p.method} ${p.route} served ${String(p.served)} of ${String(p.times)}`)
}

export async function runCase(
  ws: ExecWorkspace,
  c: Case,
  reasons: readonly string[] = [],
  faults?: string,
  probe?: RssProbe,
  requestProbe?: RequestProbe,
): Promise<{
  exitCode: number
  out: string
  err: string
  elapsed: number
  rss: number | null
  checkOut: string | null
  notes: string[]
}> {
  for (const [id, raw] of Object.entries(c.session_profiles ?? {})) {
    const profile = SessionProfile(raw, `session ${id}`)
    if (ws.listSessions().some((session) => session.sessionId === id))
      await ws.setSessionProfile(id, profile)
    else ws.createSession(id, { profile })
  }
  for (const document of c.documents ?? []) {
    const options = document.session === undefined ? {} : { sessionId: document.session }
    if (document.kind === 'vfs') await ws.vfsMd(document.path, options)
    else await ws.skillMd(document.path, options)
  }
  if (c.clear_cache === true) {
    // A full clear means the file cache AND every mount's index cache:
    // remote listings live in the mount's index, and a listing
    // populated by an earlier case must not leak into this one. Every
    // mount carries a store, built when its driver was placed, so there
    // is nothing to probe for.
    await ws.cache.clear()
    for (const m of ws.mounts()) await m.indexStore.clear()
  }
  const start = performance.now()
  if (c.answer !== undefined) await answerDecisions(ws, c.answer)
  const checks = (reasons.length > 0 || c.explain === true) && c.explain_blind === undefined
  let predicted: [number, string] | null = null
  let recorded = 0
  if (checks) {
    const before = ws.decisions.pending().length
    predicted = await predictedRefusal(ws, c)
    // Counted here, not after the run: the run records its own question,
    // and charging that to the dry run would fail every ask case.
    recorded = ws.decisions.pending().length - before
  }
  const recordStart = c.check?.read_paths === true ? ws.vfs.records.length : 0
  if (c.faults !== undefined) {
    if (faults === undefined) throw new Error(`case ${c.id}: faults need a target on a fake`)
    await armFaults(faults, c.faults)
  }
  let unspent: string[] = []
  let requests: string[] = []
  let result: ExecResult
  let elapsed: number
  if (c.expect.rss !== undefined && probe === undefined)
    throw new Error(`case ${c.id}: rss needs the node runner's probe`)
  const base = c.expect.rss === undefined ? null : (probe?.baseline(c.id) ?? null)
  try {
    const run = () => ws.shell(c.command, c.session === undefined ? {} : { sessionId: c.session })
    if (c.expect.requests !== undefined) {
      if (!requestProbe) throw new Error(`case ${c.id}: requests need the node runner's probe`)
      ;[result, requests] = await requestProbe(faults, c.expect.requests, run)
    } else result = await run()
    elapsed = (performance.now() - start) / 1000
  } finally {
    if (c.faults !== undefined && faults !== undefined) unspent = await disarmFaults(faults)
  }
  const out = DEC.decode(result.stdout)
  const err = DEC.decode(result.stderr)
  const checkOut =
    c.check?.read_paths === true
      ? JSON.stringify(
          ws.vfs.records
            .slice(recordStart)
            .filter((r) => r.op === 'read')
            .map((r) => r.path),
        ) + '\n'
      : c.check !== undefined
        ? await statCheck(ws, c.check)
        : null
  return {
    exitCode: result.exitCode,
    out,
    err,
    elapsed,
    // A command that needs no new memory can read a little below its baseline.
    rss: base === null || probe === undefined ? null : Math.max(0, probe.peak(c.id) - base) / MIB,
    checkOut,
    notes: [
      ...undecodable({ stdout: result.stdout, stderr: result.stderr }),
      ...unspent,
      ...requests,
      ...(checks ? explainNotes(predicted, recorded, result.exitCode, out, err) : []),
    ],
  }
}

export function compare(
  c: Case,
  exitCode: number,
  out: string,
  err: string,
  elapsed: number,
  checkOut: string | null = null,
  notes: readonly string[] = [],
  rss: number | null = null,
): string[] {
  const diffs: string[] = [...notes]
  if (exitCode !== c.expect.exit) diffs.push(`exit: expected ${c.expect.exit}, got ${exitCode}`)
  if (out !== c.expect.stdout)
    diffs.push(`stdout: expected ${JSON.stringify(c.expect.stdout)}, got ${JSON.stringify(out)}`)
  if (err !== c.expect.stderr)
    diffs.push(`stderr: expected ${JSON.stringify(c.expect.stderr)}, got ${JSON.stringify(err)}`)
  if (c.check !== undefined && checkOut !== c.expect.check)
    diffs.push(`check: expected ${JSON.stringify(c.expect.check)}, got ${JSON.stringify(checkOut)}`)
  const bounds = c.expect.elapsed
  if (bounds !== undefined && (elapsed < bounds.min || elapsed > bounds.max))
    diffs.push(
      `elapsed: expected [${String(bounds.min)}, ${String(bounds.max)}], got ${elapsed.toFixed(3)}`,
    )
  const mib = c.expect.rss
  if (mib !== undefined && (rss === null || rss < mib.min || rss > mib.max))
    diffs.push(
      `rss: expected [${String(mib.min)}, ${String(mib.max)}] MiB, got ${rss === null ? 'none' : rss.toFixed(1)}`,
    )
  return diffs
}

const MIB = 2 ** 20
