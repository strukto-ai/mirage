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

import { createReadStream, createWriteStream } from 'node:fs'
import { access, link, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { JsonValue } from '@struktoai/mirage-core/types'
import { newWorkspaceId } from '@struktoai/mirage-core/utils/ids'
import { getLogger } from '@struktoai/mirage-core/utils/log'
import { isRecord } from '@struktoai/mirage-core/utils/records'
import type { Command } from 'commander'
import { boundedMap } from '@struktoai/mirage-core/concurrency/limiter'
import { type DaemonClient, makeClient } from './client.ts'
import { keepPolicyNames } from './policy.ts'
import { header, isLocalUrl, resolveWorkspace, WORKSPACE } from './settings.ts'
import {
  emit,
  errorMessage,
  fail,
  formatAge,
  formatTable,
  handleList,
  handleResponse,
  writeBody,
} from './output.ts'

const logger = getLogger('mirage.cli.workspace')

// Read the file while loading the parsers. Other verbs pay for neither import.
async function readDocument(path: string, kind?: 'profile' | 'config') {
  const [text, config, { parse }, { managedConfigError }] = await Promise.all([
    readFile(path, 'utf8').catch((err: unknown) => {
      if (kind !== undefined && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        fail(`${kind === 'profile' ? 'profile ' : ''}file not found: ${path}`, 2)
      }
      if (kind === 'profile') fail(`invalid profile YAML/JSON at ${path}: ${String(err)}`, 2)
      throw err
    }),
    import('@struktoai/mirage-node/config'),
    import('yaml'),
    import('@struktoai/mirage-core/resources/refs'),
  ])
  return {
    config,
    parse: () => {
      const raw = parse(text) as JsonValue
      const message = kind !== 'profile' && managedConfigError(raw)
      if (message) throw new Error(message)
      return raw
    },
  }
}

// Rebase a partial config as `create` does. Overrides and tool registrations
// need no mounts. Mirrors Python's `load_config_argument`.
export async function loadConfigArgument(path: string): Promise<Record<string, JsonValue>> {
  const { config: host, parse } = await readDocument(path, 'config')
  let config: JsonValue
  try {
    config = host.interpolateEnv(parse(), host.readProcessEnv())
  } catch (err: unknown) {
    fail(`invalid config YAML/JSON at ${path}: ${String(err)}`, 2)
  }
  if (!isRecord(config)) {
    fail('config source must be a mapping', 2)
  }
  keepPolicyNames(config, () => {
    host.absolutizeScripts(config, dirname(resolve(path)))
  })
  return config
}

/**
 * A workspace config file, checked and env-interpolated here (the user's
 * shell env is the source of truth, and a missing var must fail before the
 * round trip), but sent in the file's own spelling: the server runs the same
 * check. Relative script paths are rebased onto the file's folder, except a
 * policy script that names a saved policy. Mirrors `resolve_config` in the
 * Python CLI; throws for a config that fails its check.
 */
export async function resolveConfig(path: string): Promise<Record<string, unknown>> {
  const { config: host, parse } = await readDocument(path)
  const parsed = parse()
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('config source must be a mapping')
  }
  const config = host.checkWorkspaceConfig(parsed)
  keepPolicyNames(config, () => {
    host.absolutizeScripts(config, dirname(resolve(path)))
  })
  return config
}

// A profile document handed to `set-profile` or `session update
// --profile-file`, read the way a config file's `profiles` entry is read:
// env-interpolated, and with a relative policy `script` rebased onto the
// file's directory. Mirrors `load_profile_argument` in the Python CLI.
export async function loadProfileArgument(path: string): Promise<JsonValue> {
  const { config: host, parse } = await readDocument(path, 'profile')
  let wrapped: { profiles: Record<string, JsonValue> }
  try {
    const doc = parse()
    if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
      fail(`profile file must hold a mapping: ${path}`, 2)
    }
    wrapped = host.interpolateEnv({ profiles: { '': doc } }, host.readProcessEnv())
  } catch (err: unknown) {
    fail(`invalid profile YAML/JSON at ${path}: ${String(err)}`, 2)
  }
  host.absolutizeScripts(wrapped, dirname(resolve(path)))
  return wrapped.profiles[''] ?? {}
}

interface WorkspaceBrief {
  id: string
  status: string
}

interface WorkspaceDetail {
  id: string
  status: string
  created_at: string
  mounts?: { prefix: string; vfs: string; mode: string }[]
  sessions?: { session_id: string; cwd: string }[]
  internals?: {
    cache_bytes: number | null
    cache_entries: number | null
    history_length: number
    in_flight_jobs: number
  } | null
}

/** What the server's policies make of a config: the verdict, then each policy's answer. */
function formatWorkspaceExplanation(said: {
  outcome: string
  reason: string
  answers: { kind: string; reason: string; policy: string }[]
}): string {
  const verdict = said.reason === '' ? said.outcome : `${said.outcome}: ${said.reason}`
  return [
    `[${verdict}]`,
    ...said.answers.map((answer) => `  ${answer.policy}: ${answer.kind}: ${answer.reason}`),
  ].join('\n')
}

function formatWorkspaceList(items: WorkspaceBrief[]): string {
  if (items.length === 0) return 'No workspaces.'
  const rows = items.map((w) => [w.id, w.status])
  return formatTable(['ID', 'STATUS'], rows)
}

function formatWorkspaceDetail(d: WorkspaceDetail): string {
  const lines: string[] = [
    `ID:        ${d.id}`,
    `Status:    ${d.status}`,
    `Created:   ${formatAge(Date.parse(d.created_at) / 1000)} ago`,
  ]
  if (d.mounts !== undefined && d.mounts.length > 0) {
    const rows = d.mounts.map((m) => [m.prefix, m.vfs, m.mode])
    lines.push('', 'Mounts:')
    for (const ln of formatTable(['PREFIX', 'VFS', 'MODE'], rows).split('\n')) {
      lines.push('  ' + ln)
    }
  }
  if (d.sessions !== undefined && d.sessions.length > 0) {
    const rows = d.sessions.map((s) => [s.session_id, s.cwd])
    lines.push('', 'Sessions:')
    for (const ln of formatTable(['SESSION', 'CWD'], rows).split('\n')) {
      lines.push('  ' + ln)
    }
  }
  if (d.internals != null) {
    lines.push('', 'Internals:')
    for (const k of ['cache_bytes', 'cache_entries', 'history_length', 'in_flight_jobs'] as const) {
      const value = d.internals[k]
      lines.push(`  ${k.padEnd(16)} ${value === null ? 'n/a (not tracked)' : String(value)}`)
    }
  }
  return lines.join('\n')
}

interface AskRecord {
  id: string
  session_id: string
  command: string
  argv: string[]
  cwd: string
  paths: string[]
  reason: string
  outcome: string | null
  scope: string
  note: string
}

interface ExecutionRecord {
  session_id: string
  command: string
  state: string
  exit: number | null
}

interface LineRecord extends ExecutionRecord {
  id: string
}

interface JobRecord extends LineRecord {
  number: number
  pid: number | null
}

interface MachineRef {
  type: string
  name: string
  id: string
}

interface ProcessRecord extends ExecutionRecord {
  pid: number
  parent: number | null
  machine: MachineRef
}

interface LogRecord {
  id: string
  command: string
  started_at: string
  exit_code: number | null
}

interface LogPage {
  items: LogRecord[]
  next: string | null
}

function formatLogs(page: LogPage): string {
  if (page.items.length === 0) return 'No logs.'
  const text = formatTable(
    ['TIME', 'EXIT', 'COMMAND'],
    page.items.map((item) => [
      item.started_at.slice(0, 19).replace('T', ' '),
      item.exit_code === null ? '' : String(item.exit_code),
      item.command.replaceAll('\n', '\\n'),
    ]),
  )
  return page.next === null ? text : `${text}\nNext page: --after ${page.next}`
}

function formatAsks(items: AskRecord[]): string {
  if (items.length === 0) return 'No asks.'
  return formatTable(
    ['ID', 'SESSION', 'COMMAND', 'STATUS', 'REASON'],
    items.map((a) => [
      a.id,
      a.session_id,
      [a.command, ...a.argv].join(' '),
      a.outcome ?? 'pending',
      a.reason,
    ]),
  )
}

function exitCell(item: ExecutionRecord): string {
  return item.exit === null ? '-' : String(item.exit)
}

function formatLines(items: LineRecord[]): string {
  if (items.length === 0) return 'No lines.'
  return formatTable(
    ['ID', 'SESSION', 'STATE', 'EXIT', 'COMMAND'],
    items.map((l) => [l.id, l.session_id, l.state, exitCell(l), l.command]),
  )
}

function formatJobs(items: JobRecord[]): string {
  if (items.length === 0) return 'No jobs.'
  return formatTable(
    ['ID', 'JOB', 'PID', 'SESSION', 'STATE', 'EXIT', 'COMMAND'],
    items.map((j) => [
      j.id,
      `%${String(j.number)}`,
      j.pid === null ? '-' : String(j.pid),
      j.session_id,
      j.state,
      exitCell(j),
      j.command,
    ]),
  )
}

function formatProcesses(items: ProcessRecord[]): string {
  if (items.length === 0) return 'No processes.'
  return formatTable(
    ['PID', 'PPID', 'MACHINE', 'SESSION', 'STATE', 'EXIT', 'COMMAND'],
    items.map((p) => [
      String(p.pid),
      String(p.parent ?? 0),
      `${p.machine.type}:${p.machine.name}`,
      p.session_id,
      p.state,
      exitCell(p),
      p.command,
    ]),
  )
}

interface MachineRecord extends MachineRef {
  state: string
}

function formatMachines(items: MachineRecord[]): string {
  if (items.length === 0) return 'No machines.'
  return formatTable(
    ['MACHINE', 'ID', 'STATE'],
    items.map((m) => [`${m.type}:${m.name}`, m.id, m.state]),
  )
}

interface FindingRecord {
  machine: string
  check: string
  state: string
  detail: string
  fix: string | null
}

/**
 * The doctor's findings as a table, each fix on a line of its own under the
 * finding it is for. Mirrors Python's `_format_findings`.
 */
function formatFindings(items: FindingRecord[]): string {
  if (items.length === 0) return 'No machines.'
  const table = formatTable(
    ['MACHINE', 'CHECK', 'STATE', 'DETAIL'],
    items.map((f) => [f.machine, f.check, f.state, f.detail]),
  ).split('\n')
  const lines = table.slice(0, 1)
  items.forEach((item, at) => {
    lines.push(table[at + 1] ?? '')
    if (item.fix) lines.push(`  fix: ${item.fix}`)
  })
  return lines.join('\n')
}

/**
 * One of the workspace's record lists, by its route: `lines`, `jobs`,
 * `processes` or `machines`. The workspace is the current one when `id` is
 * undefined.
 */
async function listRecords(
  id: string | undefined,
  kind: string,
  filters: Record<string, string | undefined>,
): Promise<unknown[]> {
  const workspace = resolveWorkspace(id)
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(filters))
    if (value !== undefined && value !== '') params.set(key, value)
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: false })
  const qs = params.toString()
  const r = await c.request(
    'GET',
    `/v1/workspaces/${encodeURIComponent(workspace)}/${kind}${qs === '' ? '' : `?${qs}`}`,
  )
  return handleList(r)
}

async function documentCmd(
  kind: 'skill' | 'vfs',
  wsId: string,
  opts: { path?: string; session?: string; profile?: string },
): Promise<void> {
  if (opts.profile !== undefined && (opts.path !== undefined || opts.session !== undefined))
    fail('--profile requires no --path or --session', 2)
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: false })
  let route = `/v1/workspaces/${encodeURIComponent(wsId)}`
  if (opts.session !== undefined) route += `/sessions/${encodeURIComponent(opts.session)}`
  route += `/${kind}-md`
  if (opts.profile !== undefined) route += `?profile=${encodeURIComponent(opts.profile)}`
  const response =
    opts.path === undefined
      ? await c.request('GET', route)
      : await c.request('PUT', route, { body: JSON.stringify({ path: opts.path }) })
  if (!response.ok) await handleResponse(response)
  if (opts.path === undefined) process.stdout.write(await response.text())
}

export function app(program: Command): Command {
  const ws = program.command('workspace').description('Manage workspaces.')
  for (const kind of ['vfs', 'skill'] as const) {
    ws.command(`${kind}-md`)
      .argument('<wsId>')
      .description(`Generate ${kind} Markdown, or expose it inside the workspace with --path.`)
      .option('--path <path>', 'Expose a live file at this workspace path.')
      .option('--session <id>', 'Limit exposure or generation to this session.')
      .option('--profile <name>', 'Preview a profile without creating a file.')
      .action(documentCmd.bind(undefined, kind))
  }

  settingsApp(ws)

  ws.command('create')
    .description(
      'Create a workspace from a config file or a saved template; daemon auto-spawns if not running.',
    )
    .argument('[config]', 'YAML/JSON workspace config')
    .option('--template <name>', 'Create from this saved template')
    .option('-w, --workspace <id>', 'Explicit workspace id')
    .option('--id <id>', 'Explicit workspace id')
    .option('--explain', "Say what the server's policies make of it; create nothing")
    .action(createCmd)

  ws.command('list').description('List active workspaces.').action(listCmd)

  ws.command('get')
    .description('Show full details for one workspace.')
    .argument('<id>')
    .option('--verbose', 'Include cache/dirty/history internals')
    .action(getCmd)

  ws.command('delete')
    .description('Stop and remove one or more workspaces.')
    .argument('<ids...>', 'Workspace ids.')
    .action(deleteCmd)

  ws.command('stop')
    .description('Stop a workspace and keep its state for start.')
    .argument('<id>', 'Workspace id.')
    .action(stopCmd)

  ws.command('start')
    .description('Start a stopped workspace from the config it was created with.')
    .argument('<id>', 'Workspace id.')
    .action(startCmd)

  ws.command('set-profile', { hidden: true })
    .description(
      'Define or replace a named profile on the live workspace. Sessions keep ' +
        'their rules until `session update` moves them, and the workspace ' +
        'config is not rewritten.',
    )
    .argument('<id>')
    .argument('<name>', "The profile's name.")
    .argument('<file>', 'YAML/JSON profile document.')
    .action(setProfileCmd)

  ws.command('clone')
    .description("Clone a workspace's live state.")
    .argument('<srcId>')
    .option('--id <id>', 'Explicit id for the clone')
    .action(cloneCmd)

  ws.command('logs')
    .description('Show completed commands, newest first.')
    .option(...WORKSPACE)
    .option('-s, --session <id>', "Only this session's commands")
    .option('--limit <count>', 'Commands per page (1-200)', '50')
    .option('--after <cursor>', 'Cursor from the previous page')
    .option('--jsonl', 'Export all matching retained commands, oldest first')
    .action(logsCmd)
  ws.command('list-asks')
    .description('List pending asks (every decision with --all).')
    .option(...WORKSPACE)
    .option('-s, --session <id>', "Only this session's asks")
    .option('--all', 'Include settled decisions, not just pending asks')
    .action(listAsksCmd)

  ws.command('list-lines')
    .description('List the lines the workspace keeps: running and newest ended.')
    .option(...WORKSPACE)
    .option('-s, --session <id>', "Only this session's lines")
    .option('--state <state>', 'Only the lines in this state')
    .action(listLinesCmd)

  ws.command('list-jobs')
    .description("List the workspace's jobs, as each session's jobs shows them.")
    .option(...WORKSPACE)
    .option('-s, --session <id>', "Only this session's jobs")
    .option('--state <state>', 'Only the jobs in this state')
    .option('--line <lineId>', 'Only the jobs this line started')
    .action(listJobsCmd)

  ws.command('list-processes')
    .description('List the processes the workspace keeps: live and newest ended.')
    .option(...WORKSPACE)
    .option('-s, --session <id>', "Only this session's processes")
    .option('--state <state>', 'Only the processes in this state')
    .option('--line <lineId>', 'Only the processes this line ran')
    .option('--job <jobId>', 'Only the processes this job ran')
    .option('--machine <machine>', 'Only the processes run on this machine (provider:name)')
    .action(listProcessesCmd)

  ws.command('list-machines')
    .description('List the machines the workspace runs programs on, each checked now.')
    .option(...WORKSPACE)
    .action(listMachinesCmd)

  ws.command('doctor')
    .description(
      'Check what each machine has of what Mirage needs there, changing nothing; each finding names its fix. A machine that checking would start, such as an E2B sandbox not running for the workspace, is left alone.',
    )
    .option(...WORKSPACE)
    .option('--machine <machine>', 'Only this machine (provider:name)')
    .action(doctorCmd)

  ws.command('allow')
    .description('Allow a pending ask; the retry of the asked line passes.')
    .argument('<id>')
    .argument('<askId>', 'Ask id, as quoted in the refusal')
    .option(
      '--scope <scope>',
      'once answers the exact line; session answers every line the rule covers',
      'once',
    )
    .option('--note <note>', 'What to record alongside the answer', '')
    .action(allowCmd)

  ws.command('deny')
    .description('Deny a pending ask; the retry is refused in the deny voice, once.')
    .argument('<id>')
    .argument('<askId>', 'Ask id, as quoted in the refusal')
    .option('--note <note>', 'What to record alongside the answer', '')
    .action(denyCmd)

  ws.command('snapshot')
    .description(
      "Snapshot a workspace. The server sends the tar back and it is written to <output> here, whether the server runs on this machine or another; with --key it goes to the server's snapshot store.",
    )
    .argument('<id>')
    .argument('[output]', 'File to write the .tar to, on this machine')
    .option('--key <key>', "Put it in the server's snapshot store instead")
    .action(snapshotCmd)

  ws.command('load')
    .description(
      "Load a workspace from a snapshot. <file> is read here and uploaded, whether the server runs on this machine or another; with --key the tar comes from the server's snapshot store.",
    )
    .argument('[file]', 'The .tar to upload; omit with --key')
    .argument('[config]', 'Workspace YAML/JSON config')
    .option('--key <key>', "Load from the server's snapshot store")
    .option('--id <id>', 'Explicit workspace id')
    .action(loadCmd)
  return ws
}

async function createCmd(
  configPath: string | undefined,
  opts: { template?: string; workspace?: string; id?: string; explain?: boolean },
): Promise<void> {
  if ((configPath === undefined) === (opts.template === undefined)) {
    fail('give a config file or --template NAME, not both', 2)
  }
  const body: { config?: Record<string, unknown>; template?: string; id?: string } = {}
  if (opts.template !== undefined) {
    body.template = opts.template
  } else if (configPath !== undefined) {
    try {
      body.config = await resolveConfig(configPath)
    } catch (err: unknown) {
      fail(err instanceof Error ? err.message : String(err), 2)
    }
  }
  const id = opts.workspace ?? opts.id
  if (id !== undefined) body.id = id
  let named = id !== undefined || (body.config?.workspace_id ?? '') !== ''
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: true })
  // This CLI's own daemon may be sent the create twice, since it can exit
  // as the request reaches it. So the workspace has its id before the
  // request goes, and sent twice the create makes that one. A remote server
  // is sent it once and names the workspace.
  if (!named && isLocalUrl(c.settings.url)) {
    body.id = newWorkspaceId()
    named = true
  }
  const explain = opts.explain === true
  const r = await c.request('POST', explain ? '/v1/workspaces?explain=true' : '/v1/workspaces', {
    body: JSON.stringify(body),
    idempotent: named,
  })
  if (explain) {
    emit(
      (await handleResponse(r)) as Parameters<typeof formatWorkspaceExplanation>[0],
      formatWorkspaceExplanation,
    )
    return
  }
  const created = (await handleResponse(r)) as WorkspaceDetail
  header(`created ${created.id}`)
  emit(created, formatWorkspaceDetail)
}

function settingsApp(ws: Command): void {
  const settings = ws.command('settings').description('Manage workspace Code Mode settings.')
  settings
    .command('get')
    .description('Show effective Code Mode settings.')
    .option(WORKSPACE_FLAGS, WORKSPACE_HELP)
    .action(settingsGetCmd)
  settings
    .command('set')
    .description('Change only the supplied Code Mode settings.')
    .option(WORKSPACE_FLAGS, WORKSPACE_HELP)
    .option('--code-mode <mode>', 'Choose codex or claude_code')
    .option('--code-mode-limits <json>', 'JSON object of limits to change')
    .option('-f, --file <file>', 'YAML or JSON settings mapping instead of individual flags')
    .action(settingsSetCmd)
  settings
    .command('reset')
    .description('Restore a setting to its default.')
    .argument('<key>', 'code_mode, code_mode_limits or code_mode_limits.FIELD')
    .option(WORKSPACE_FLAGS, WORKSPACE_HELP)
    .action(settingsResetCmd)
}

async function settingsGetCmd(opts: { workspace?: string }): Promise<void> {
  await workspaceSettings(opts.workspace)
}

async function workspaceSettings(
  workspace: string | undefined,
  patch?: Record<string, unknown>,
): Promise<void> {
  const path = `/v1/workspaces/${encodeURIComponent(resolveWorkspace(workspace))}/settings`
  const client = makeClient()
  await client.ensureRunning({ allowSpawn: false })
  const response =
    patch === undefined
      ? await client.request('GET', path)
      : await client.request('PATCH', path, { body: JSON.stringify(patch) })
  emit(await handleResponse(response))
}

async function settingsSetCmd(opts: {
  workspace?: string
  codeMode?: string
  codeModeLimits?: string
  file?: string
}): Promise<void> {
  let patch: Record<string, unknown> = {}
  if (opts.file !== undefined) {
    if (opts.codeMode !== undefined || opts.codeModeLimits !== undefined)
      fail('--file takes no --code-mode or --code-mode-limits', 2)
    patch = await loadConfigArgument(opts.file)
  }
  if (opts.codeMode !== undefined) patch.code_mode = opts.codeMode
  if (opts.codeModeLimits !== undefined) {
    try {
      patch.code_mode_limits = JSON.parse(opts.codeModeLimits) as unknown
    } catch {
      fail('--code-mode-limits takes a JSON object', 2)
    }
    if (!isRecord(patch.code_mode_limits)) fail('--code-mode-limits takes a JSON object', 2)
  }
  const keys = Object.keys(patch)
  if (keys.length === 0 || keys.some((k) => k !== 'code_mode' && k !== 'code_mode_limits'))
    fail('expected code_mode or code_mode_limits settings', 2)
  if (patch.code_mode != null && patch.code_mode !== 'codex' && patch.code_mode !== 'claude_code')
    fail('--code-mode must be codex or claude_code', 2)
  const limits = patch.code_mode_limits
  if (
    limits != null &&
    (!isRecord(limits) ||
      Object.values(limits).some(
        (v) => v !== null && (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1),
      ))
  )
    fail('code_mode_limits takes a mapping of positive integers or null', 2)
  await workspaceSettings(opts.workspace, patch)
}

async function settingsResetCmd(key: string, opts: { workspace?: string }): Promise<void> {
  if (key === 'code_mode' || key === 'code_mode_limits')
    return workspaceSettings(opts.workspace, { [key]: null })
  if (/^code_mode_limits\.[^.]+$/.test(key))
    return workspaceSettings(opts.workspace, {
      code_mode_limits: { [key.slice('code_mode_limits.'.length)]: null },
    })
  fail('expected code_mode, code_mode_limits or code_mode_limits.FIELD', 2)
}

async function listCmd(): Promise<void> {
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: false })
  emit(
    (await handleList(await c.request('GET', '/v1/workspaces'))) as WorkspaceBrief[],
    formatWorkspaceList,
  )
}

async function getCmd(id: string, opts: { verbose?: boolean }): Promise<void> {
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: false })
  const path =
    `/v1/workspaces/${encodeURIComponent(id)}` + (opts.verbose === true ? '?verbose=true' : '')
  emit(
    (await handleResponse(await c.request('GET', path))) as WorkspaceDetail,
    formatWorkspaceDetail,
  )
}

/**
 * Delete up to `DELETE_CONCURRENCY` workspaces at a time, going on past a
 * failure. Results and failures are reported in the order the ids were
 * given; any failure makes the command exit 2.
 */
async function deleteCmd(ids: string[]): Promise<void> {
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: false })
  const outcomes = await boundedMap(ids, (id) => deleteOne(c, id), DELETE_CONCURRENCY)
  const deleted = outcomes.filter((o): o is Record<string, unknown> => typeof o !== 'string')
  for (const o of outcomes) if (typeof o === 'string') process.stderr.write(`${o}\n`)
  if (deleted.length > 0) header(`deleted ${deletedNames(deleted)}`)
  emit({ items: deleted }, formatDeleted)
  if (deleted.length < outcomes.length) process.exitCode = 2
}

const DELETE_CONCURRENCY = 10

/** Delete one workspace: its item when deleted, else the line to report on stderr. */
async function deleteOne(c: DaemonClient, id: string): Promise<Record<string, unknown> | string> {
  let r: Response
  let text: string
  try {
    r = await c.request('DELETE', `/v1/workspaces/${encodeURIComponent(id)}`)
    text = await r.text()
  } catch (e) {
    const err = e as Error
    const reason = err.cause instanceof Error ? `${err.message}: ${err.cause.message}` : err.message
    return `${id}: ${reason}`
  }
  if (!r.ok) return `${id}: error ${String(r.status)}: ${errorMessage(text)}`
  return { id, ...deletedBody(text) }
}

/**
 * The fields a delete answered with, or none when its body is empty or not a
 * JSON object, such as a proxy's page: the delete succeeded either way.
 */
function deletedBody(text: string): Record<string, unknown> {
  if (text === '') return {}
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch (err) {
    logger.debug?.('delete answer is not JSON', err)
    return {}
  }
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {}
}

function deletedNames(deleted: Record<string, unknown>[]): string {
  if (deleted.length === 1) return String(deleted[0]?.id)
  return `${String(deleted.length)} workspaces`
}

function formatDeleted(answer: { items: Record<string, unknown>[] }): string {
  if (answer.items.length === 0) return 'No workspace deleted.'
  return answer.items.map((d) => `Deleted workspace ${String(d.id)}.`).join('\n')
}

async function stopCmd(id: string): Promise<void> {
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: false })
  const stopped = (await handleResponse(
    await c.request('POST', `/v1/workspaces/${encodeURIComponent(id)}/stop`),
  )) as { id: string }
  header(`stopped ${id}`)
  emit(stopped, (d) => `Stopped workspace ${d.id}.`)
}

async function startCmd(id: string): Promise<void> {
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: true })
  const started = (await handleResponse(
    await c.request('POST', `/v1/workspaces/${encodeURIComponent(id)}/start`, {
      idempotent: true,
    }),
  )) as { id: string }
  header(`started ${id}`)
  emit(started, (d) => `Started workspace ${d.id}.`)
}

async function setProfileCmd(id: string, name: string, file: string): Promise<void> {
  const body = await loadProfileArgument(file)
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: false })
  emit(
    await handleResponse(
      await c.request(
        'PUT',
        `/v1/workspaces/${encodeURIComponent(id)}/profiles/${encodeURIComponent(name)}`,
        { body: JSON.stringify(body) },
      ),
    ),
  )
}

async function cloneCmd(srcId: string, opts: { id?: string }): Promise<void> {
  const body: Record<string, unknown> = {}
  if (opts.id !== undefined) body.id = opts.id
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: false })
  const r = await c.request('POST', `/v1/workspaces/${encodeURIComponent(srcId)}/clone`, {
    body: JSON.stringify(body),
  })
  emit((await handleResponse(r)) as WorkspaceDetail, formatWorkspaceDetail)
}

async function logsCmd(opts: {
  workspace?: string
  session?: string
  limit: string
  after?: string
  jsonl?: boolean
}): Promise<void> {
  const id = resolveWorkspace(opts.workspace)
  const params = new URLSearchParams({ limit: opts.limit })
  if (opts.session !== undefined) params.set('session', opts.session)
  if (opts.after !== undefined) params.set('after', opts.after)
  if (opts.jsonl === true) params.set('format', 'jsonl')
  const client = makeClient()
  await client.ensureRunning({ allowSpawn: false })
  const response = await client.request(
    'GET',
    `/v1/workspaces/${encodeURIComponent(id)}/logs?${params.toString()}`,
  )
  if (opts.jsonl === true && response.status < 400) {
    await writeBody(response)
    return
  }
  emit((await handleResponse(response)) as LogPage, formatLogs)
}

async function listAsksCmd(opts: {
  workspace?: string
  session?: string
  all?: boolean
}): Promise<void> {
  const id = resolveWorkspace(opts.workspace)
  const params = new URLSearchParams()
  if (opts.session !== undefined) params.set('session_id', opts.session)
  if (opts.all === true) params.set('all', 'true')
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: false })
  const qs = params.toString()
  const r = await c.request(
    'GET',
    `/v1/workspaces/${encodeURIComponent(id)}/asks${qs === '' ? '' : `?${qs}`}`,
  )
  emit((await handleList(r)) as AskRecord[], formatAsks)
}

async function listLinesCmd(opts: {
  workspace?: string
  session?: string
  state?: string
}): Promise<void> {
  const found = await listRecords(opts.workspace, 'lines', {
    session_id: opts.session,
    state: opts.state,
  })
  emit(found as LineRecord[], formatLines)
}

async function listJobsCmd(opts: {
  workspace?: string
  session?: string
  state?: string
  line?: string
}): Promise<void> {
  const found = await listRecords(opts.workspace, 'jobs', {
    session_id: opts.session,
    state: opts.state,
    line_id: opts.line,
  })
  emit(found as JobRecord[], formatJobs)
}

async function listProcessesCmd(opts: {
  workspace?: string
  session?: string
  state?: string
  line?: string
  job?: string
  machine?: string
}): Promise<void> {
  const found = await listRecords(opts.workspace, 'processes', {
    session_id: opts.session,
    state: opts.state,
    line_id: opts.line,
    job_id: opts.job,
    machine: opts.machine,
  })
  emit(found as ProcessRecord[], formatProcesses)
}

async function listMachinesCmd(opts: { workspace?: string }): Promise<void> {
  emit((await listRecords(opts.workspace, 'machines', {})) as MachineRecord[], formatMachines)
}

async function doctorCmd(opts: { workspace?: string; machine?: string }): Promise<void> {
  emit(
    (await listRecords(opts.workspace, 'doctor', { machine: opts.machine })) as FindingRecord[],
    formatFindings,
  )
}

async function allowCmd(
  id: string,
  askId: string,
  opts: { scope: string; note: string },
): Promise<void> {
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: false })
  const r = await c.request(
    'POST',
    `/v1/workspaces/${encodeURIComponent(id)}/asks/${encodeURIComponent(askId)}`,
    {
      body: JSON.stringify({ answer: 'allow', scope: opts.scope, note: opts.note }),
    },
  )
  emit((await handleResponse(r)) as AskRecord, (d) => `Allowed ${d.id} (${d.scope}).`)
}

async function denyCmd(id: string, askId: string, opts: { note: string }): Promise<void> {
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: false })
  const r = await c.request(
    'POST',
    `/v1/workspaces/${encodeURIComponent(id)}/asks/${encodeURIComponent(askId)}`,
    {
      body: JSON.stringify({ answer: 'deny', note: opts.note }),
    },
  )
  emit((await handleResponse(r)) as AskRecord, (d) => `Denied ${d.id}.`)
}

/** Finish the download before touching the output, even on disconnect. */
async function writeSnapshot(response: Response, target: string): Promise<number> {
  const prefix = '.mirage-snapshot-'
  let folder: string | undefined
  try {
    try {
      folder = await mkdtemp(join(dirname(target), prefix))
    } catch (err) {
      // An existing output can be writable even if its directory isn't.
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'EACCES' && code !== 'EPERM' && code !== 'EROFS') throw err
      logger.debug?.('staging snapshot in system temp', err)
      folder = await mkdtemp(join(tmpdir(), prefix))
    }
    const staged = join(folder, 'snapshot')
    const file = createWriteStream(staged)
    await pipeline(response.body === null ? [] : Readable.fromWeb(response.body), file)
    try {
      await link(staged, target)
    } catch (err) {
      // Existing paths keep their mode and links. A different volume also needs a copy.
      logger.debug?.('copying snapshot after link failed', err)
      await pipeline(createReadStream(staged), createWriteStream(target))
    }
    return file.bytesWritten
  } finally {
    if (folder === undefined) await response.body?.cancel()
    else await rm(folder, { recursive: true, force: true })
  }
}

async function snapshotCmd(
  id: string,
  output: string | undefined,
  opts: { key?: string },
): Promise<void> {
  if (output !== undefined && opts.key !== undefined) {
    fail('snapshot takes an output file or --key', 2)
  }
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: false })
  const path = `/v1/workspaces/${encodeURIComponent(id)}/snapshot`
  const human = (d: { id: string; size: number }, target: string): string =>
    `Snapshot ${d.id} -> ${target} (${d.size.toLocaleString()} bytes).`
  if (opts.key !== undefined) {
    const key = opts.key
    const r = await c.request('POST', path, {
      body: JSON.stringify({ key }),
      timeoutMs: null,
    })
    emit((await handleResponse(r)) as { id: string; key: string; size: number }, (d) =>
      human(d, key),
    )
    return
  }
  if (output === undefined) fail('snapshot takes an output file or --key', 2)
  const target = output
  const r = await c.request('GET', path, { timeoutMs: null })
  if (!r.ok) await handleResponse(r)
  const size = await writeSnapshot(r, target)
  emit({ id, path: target, size }, (d) => human(d, target))
}

async function loadCmd(
  first: string | undefined,
  second: string | undefined,
  opts: { key?: string; id?: string },
): Promise<void> {
  const given = [first, second].filter((p): p is string => p !== undefined)
  if (opts.key !== undefined && given.length > 1) fail('load takes a FILE or --key, not both', 2)
  if (opts.key === undefined && given.length === 0) {
    fail('load takes a FILE (or --key) and an optional CONFIG', 2)
  }
  const tarPath = opts.key === undefined ? given.shift() : undefined
  const configPath = given[0]
  if (tarPath !== undefined)
    await access(tarPath).catch(() => fail(`file not found: ${tarPath}`, 2))
  const body: Record<string, JsonValue> = {}
  if (opts.id !== undefined) body.id = opts.id
  if (configPath !== undefined) body.override = await loadConfigArgument(configPath)
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: true })
  const r =
    tarPath === undefined
      ? await c.request('POST', '/v1/workspaces/load', {
          body: JSON.stringify({ ...body, key: opts.key }),
          timeoutMs: null,
        })
      : await c.requestUpload('POST', '/v1/workspaces/load', body, {
          name: 'snapshot',
          data: createReadStream(tarPath),
        })
  const created = (await handleResponse(r)) as WorkspaceDetail
  header(`created ${created.id}`)
  emit(created, formatWorkspaceDetail)
}
