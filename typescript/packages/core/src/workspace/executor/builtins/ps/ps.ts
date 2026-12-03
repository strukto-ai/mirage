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

import {
  UNKNOWN_NAME,
  groupLabel,
  ownerLabel,
  sessionGid,
  sessionUid,
} from '../../../../commands/builtin/utils/identity.ts'
import { gnuStrftime } from '../../../../commands/builtin/utils/strftime.ts'
import { currentCaller, type RedirectResult } from '../../../../context/session_context.ts'
import { IOResult } from '../../../../io/types.ts'
import {
  shownMachine,
  shownPid,
  type Process,
  type ProcessTraits,
  type ProcessUsage,
} from '../../../../execution/process/types.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import { endsLine } from '../../../../shell/helpers.ts'
import { ProcessId } from '../../../../execution/types.ts'
import type { JobTable } from '../../../../execution/job/index.ts'
import { systemNow } from '../../../../utils/clock.ts'
import { shlexSplit } from '../../../../utils/shlex.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { zoneFromEnv } from '../../../../utils/timezone.ts'
import type { SessionView } from '../../../../view/types.ts'
import type { SessionState } from '../../../session/session.ts'
import { ExecutionNode } from '../../../types.ts'
import { LOWEST_PRIORITY } from '../../../lookup/constants.ts'
import { MAX_PID_OPERAND } from '../constants.ts'
import { grantsOf, jobResult, namedMachines, onMachine, sessionOf } from '../jobspec.ts'
import * as constants from './constants.ts'
import type { PsContext, PsOptions } from './types.ts'

// Opt in by assigning a debug sink, as Python's module logger is off until
// configured.
export const logger: { debug?: (message: string) => void } = {}

/** One `-p` list, refused in procps's words. */
function psPids(value: string, option: string): number[] {
  const tokens = value.split(/[\s,]+/).filter((t) => t !== '')
  if (tokens.length === 0) throw new Error(`list of process IDs must follow ${option}`)
  return tokens.map((token) => {
    if (!/^[+-]?[0-9]+$/.test(token)) throw new Error('process ID list syntax error')
    const number = Number(token)
    if (number <= 0 || number > MAX_PID_OPERAND) throw new Error('process ID out of range')
    return number
  })
}

/** One `-C` list of command names, refused in procps's words. */
function psNames(value: string, option: string): string[] {
  if (value === '') throw new Error(`list of command names must follow ${option}`)
  const names: string[] = []
  for (const item of value.split(',')) {
    if (item.trim() === '') throw new Error('improper list')
    for (const name of item.split(/\s+/)) if (name !== '') names.push(name)
  }
  return names
}

/** How many bytes one character takes in UTF-8. */
function utf8Size(char: string): number {
  const point = char.codePointAt(0) ?? 0
  if (point < 0x80) return 1
  if (point < 0x800) return 2
  return point < 0x10000 ? 3 : 4
}

/**
 * A program's name as the kernel keeps it, its first 15 bytes of UTF-8,
 * shown as procps shows it: a character the cut splits prints one `?` per
 * byte kept. Returns the name as shown, and whether the cut split a
 * character.
 */
function commCut(name: string): [string, boolean] {
  let used = 0
  let shown = ''
  for (const char of name) {
    const size = utf8Size(char)
    if (used + size > constants.COMM_WIDTH) {
      const left = constants.COMM_WIDTH - used
      return [shown + '?'.repeat(left), left > 0]
    }
    used += size
    shown += char
  }
  return [shown, false]
}

/**
 * A process's name as procps keeps it: the base name of its program, cut as
 * the kernel cuts it. A command Mirage spells (a line as typed, a program's
 * words joined) names the program in its first word, its quotes removed; a
 * process a scan found carries the machine's arguments as read, spaces
 * between, so its first word is the program's as it stands.
 */
function comm(info: Process): string {
  let words = info.command.split(/\s+/).filter((word) => word !== '')
  if (info.program || info.machinePid === null) {
    try {
      words = shlexSplit(info.command)
    } catch (err) {
      logger.debug?.(`ps: ${JSON.stringify(info.command)} read word by word: ${String(err)}`)
    }
  }
  const head = words[0] ?? ''
  return commCut(head.split('/').pop() ?? '')[0]
}

/**
 * What a `-C` name compares equal to: the name cut as the kernel cuts one,
 * or, where that cut splits a character, the name whole, longer than any
 * name the kernel keeps, so it selects nothing, as in procps.
 */
function selectedName(name: string): string {
  const [cut, split] = commCut(name)
  return split ? name : cut
}

/** One `-o` list: `key` or `key=header`, refused in procps's words. */
function psColumns(value: string, option: string): [string, string][] {
  if (value.trim() === '') throw new Error(`format specification must follow ${option}`)
  const columns: [string, string][] = []
  for (const item of value.split(',')) {
    if (item.trim() === '') throw new Error('improper format list')
    for (const token of item.split(/\s+/).filter((t) => t !== '')) {
      const equal = token.indexOf('=')
      const key = equal < 0 ? token : token.slice(0, equal)
      const column = constants.COLUMNS[key]
      if (column === undefined) throw new Error(`unknown user-defined format specifier "${key}"`)
      columns.push([key, equal < 0 ? column[0] : token.slice(equal + 1)])
    }
  }
  return columns
}

/**
 * Parse the procps selection and output options a runner answers: SysV
 * letters after one dash, BSD letters with none, and the
 * `--pid`/`--format`/`--forest`/`--machine` long forms; `-p`, `-C` and `-o`
 * repeat and accumulate. BSD `f` and `--forest` draw the forest; `-f` and BSD `u`/`w`
 * pick a layout the processes do not have, so they leave the plain one.
 */
function parsePs(words: string[]): PsOptions {
  const pids = new Set<number>()
  const select = (picked: number[]) => {
    for (const pid of picked) pids.add(pid)
  }
  const names = new Set<string>()
  const columns: [string, string][] = []
  let all = false
  let forest = false
  let machine: string | null = null
  let at = 0
  while (at < words.length) {
    const word = words[at++] ?? ''
    if (word === '--forest') {
      forest = true
      continue
    }
    if (word.startsWith('--')) {
      const equal = word.indexOf('=')
      const option = equal < 0 ? word : word.slice(0, equal)
      if (option !== '--pid' && option !== '--format' && option !== '--machine')
        throw new Error('unknown gnu long option')
      const value = equal < 0 ? (words[at++] ?? '') : word.slice(equal + 1)
      if (option === '--machine') machine = value
      else if (option === '--pid') select(psPids(value, option))
      else for (const item of psColumns(value, option)) columns.push(item)
      continue
    }
    if (!word.startsWith('-')) {
      if (!/^[auxwf]+$/.test(word)) throw new Error('unsupported option (BSD syntax)')
      all ||= /[ax]/.test(word)
      forest ||= word.includes('f')
      continue
    }
    let letters = word.slice(1)
    while (letters !== '') {
      const flag = letters.charAt(0)
      letters = letters.slice(1)
      if (constants.ALL.has(flag)) {
        all = true
        continue
      }
      if (flag === 'f') continue
      if (flag !== 'p' && flag !== 'C' && flag !== 'o') throw new Error('unsupported SysV option')
      const value = letters !== '' ? letters : (words[at++] ?? '')
      letters = ''
      if (flag === 'p') select(psPids(value, '-p'))
      else if (flag === 'C') for (const name of psNames(value, '-C')) names.add(selectedName(name))
      else for (const item of psColumns(value, '-o')) columns.push(item)
    }
  }
  return { pids, all, columns, forest, machine, names }
}

/** One row in procps's layout: each column padded but the last. */
function psRow(keys: readonly string[], cells: readonly string[]): string {
  return keys
    .map((key, at) => {
      const [, width, right] = constants.COLUMNS[key] ?? ['', 0, false, '']
      const cell = cells[at] ?? ''
      if (right) return cell.padStart(width)
      return at === keys.length - 1 ? cell : cell.padEnd(width)
    })
    .join(' ')
}

/** procps's etime: `[[DD-]hh:]mm:ss`. */
function elapsed(seconds: number): string {
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const secs = seconds % 60
  const clock = (days > 0 || hours > 0 ? [hours, minutes, secs] : [minutes, secs])
    .map((n) => String(n).padStart(2, '0'))
    .join(':')
  return days > 0 ? `${String(days)}-${clock}` : clock
}

/**
 * One start-time column, lstart, start, stime or bsdstart, in the layouts
 * measured from procps-ng 4.0.4's `ps -o` output: a day-old start prints its
 * date, a recent one its clock.
 */
function started(fact: string, info: Process, ctx: PsContext): string {
  const start = new Date(info.startedAt * 1000)
  if (fact === 'lstart') return gnuStrftime(start, '%a %b %e %H:%M:%S %Y', ctx.zone)
  const old = ctx.now - info.startedAt > 86400
  if (fact === 'start') return gnuStrftime(start, old ? '  %b %d' : '%H:%M:%S', ctx.zone)
  if (fact === 'bsdstart') return gnuStrftime(start, old ? '%b %e' : '%H:%M', ctx.zone)
  const now = ctx.zone.parts(new Date(ctx.now * 1000))
  const then = ctx.zone.parts(start)
  if (now.year !== then.year) return gnuStrftime(start, '%Y', ctx.zone)
  if (now.month !== then.month || now.day !== then.day) {
    return gnuStrftime(start, '%b%d', ctx.zone)
  }
  return gnuStrftime(start, '%H:%M', ctx.zone)
}

/**
 * One -o cell for a process. The owner columns print the calling session's
 * user and group, by name in the name columns and by number in the id
 * columns, as `id` does, and `-` for another session's runner, whose profile
 * this one cannot name. A runner of the calling session belongs to the
 * session `$$` leads; another session's to its own group. The machine column
 * names the machine a program runs on, `mirage` for a process that is
 * Mirage's own, and each pid column shows what the agent knows it by: a
 * program's pid on its machine. `branch` is what a forest draws before its
 * command.
 */
/**
 * One usage column of a program a scan read; what procps prints for nothing
 * used where there is no reading, as for Mirage's own. Mirrors Python's
 * `_usage_cell`.
 */
function usageCell(fact: string, usage: ProcessUsage | null): string {
  if (usage === null) return constants.USAGE_FACTS[fact] ?? ''
  if (fact === 'cpu_percent') return usage.cpuPercent.toFixed(1)
  if (fact === 'mem_percent') return usage.memoryPercent.toFixed(1)
  if (fact === 'rss') return String(usage.rss)
  if (fact === 'vsz') return String(usage.vsz)
  const total = Math.trunc(usage.cpuSeconds)
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const clock = [hours, minutes, total % 60].map((part) => String(part).padStart(2, '0')).join(':')
  return days > 0 ? `${String(days)}-${clock}` : clock
}

function psCell(key: string, info: Process, ctx: PsContext, branch: string): string {
  const fact = constants.COLUMNS[key]?.[3] ?? ''
  const fixed = constants.FIXED[fact]
  if (fixed !== undefined) return fixed
  if (fact in constants.USAGE_FACTS) return usageCell(fact, info.usage ?? null)
  if (fact === 'machine') return shownMachine(info)
  const session =
    info.leader ??
    (info.sessionId === ctx.sessionId && ctx.shellPid !== null
      ? ctx.shellPid
      : info.group || info.id.pid)
  const niceness = info.niceness ?? 0
  if (fact === 'nice') return String(niceness)
  if (fact === 'pri') return String(LOWEST_PRIORITY - niceness)
  if (fact === 'priority') return String(constants.PRIORITY_BASE + niceness)
  if (fact === 'opri') return String(constants.OLD_PRIORITY_BASE + niceness)
  if (fact === 'pid') return String(shownPid(info))
  // What outlives its parent is init's, as on any machine.
  if (fact === 'ppid') {
    if (info.parent) return String(ctx.shown.get(info.parent) ?? 1)
    return info.machinePid !== null ? '1' : '0'
  }
  if (fact === 'pgid') {
    const group = info.group || info.id.pid
    return String(ctx.shown.get(group) ?? group)
  }
  if (fact === 'sid') return String(ctx.shown.get(session) ?? session)
  if (fact === 'stat' || fact === 'state') {
    const state =
      info.shownState ??
      (info.id.pid === ctx.running && info.state === 'running' ? 'R' : constants.STATES[info.state])
    return state + (fact === 'stat' && info.id.pid === session ? 's' : '')
  }
  if (fact === 'comm') return branch + comm(info)
  if (fact === 'user' || fact === 'uid' || fact === 'group' || fact === 'gid') {
    if (info.sessionId !== ctx.sessionId) return UNKNOWN_NAME
    if (fact === 'user') return ownerLabel(null, ctx.identity)
    if (fact === 'group') return groupLabel(null, ctx.identity)
    return String(fact === 'uid' ? sessionUid(ctx.identity) : sessionGid(ctx.identity))
  }
  const age = Math.max(0, Math.floor(ctx.now - info.startedAt))
  if (fact === 'etime') return elapsed(age)
  if (fact === 'etimes') return String(age)
  if (['lstart', 'start', 'stime', 'bsdstart'].includes(fact)) return started(fact, info, ctx)
  return branch + info.command
}

/**
 * The rows as procps draws a forest: each process under its parent,
 * siblings by pid, a process whose parent is not listed a root; each with
 * what goes before its command. Mirrors Python's `_forest`.
 */
/**
 * The processes as bash runs them. A background pipeline's stages are its
 * shell's children, with nothing between them, and `ps` is a program of its
 * own: run last on a line, the shell replaced itself with it; run before more
 * of the line, it is the shell's child. Its own row carries what its wrappers
 * changed (`nice ps`, `setsid ps`), as the program they exec. Answers the
 * processes to list and the one to show running. Mirrors Python's
 * `_as_bash_runs_them`.
 */
function asBashRunsThem(
  listed: readonly Process[],
  own: string,
  running: Process | null,
  nextPid: number,
  lastOnLine: boolean,
  traits: ProcessTraits,
): [readonly Process[], Process | null] {
  const jobs = new Map(
    listed
      .filter((info) => (info.stages?.length ?? 0) > 0)
      .map((info) => [info.id.pid, info.parent]),
  )
  const rows = listed
    .filter((info) => (info.stages?.length ?? 0) === 0)
    .map((info) => {
      const above = info.parent === null ? undefined : jobs.get(info.parent)
      return above === undefined ? info : { ...info, parent: above }
    })
  const alone = running !== null && !/[;&|\n]/.test(running.command)
  if (running === null || (alone && traits.wrappers.length === 0)) return [rows, running]
  if (lastOnLine || alone) {
    const shown = wearing({ ...running, command: own }, traits)
    return [rows.map((row) => (row.id.pid === shown.id.pid ? shown : row)), shown]
  }
  const child = wearing(
    {
      ...running,
      id: new ProcessId(running.id.workspaceId, nextPid),
      parent: running.id.pid,
      command: own,
    },
    traits,
  )
  return [[...rows, child], child]
}

/** A row with what the wrappers around it changed. Mirrors Python's `_wearing`. */
function wearing(info: Process, traits: ProcessTraits): Process {
  if (traits.leads) {
    return { ...info, niceness: traits.niceness, group: info.id.pid, leader: info.id.pid }
  }
  return { ...info, niceness: traits.niceness }
}

function forest(rows: readonly Process[]): [Process, string][] {
  const listed = new Set(rows.map((info) => info.id.pid))
  const children = new Map<number | null, Process[]>()
  for (const info of [...rows].sort((a, b) => a.id.pid - b.id.pid)) {
    const above = info.parent !== null && listed.has(info.parent) ? info.parent : null
    children.set(above, [...(children.get(above) ?? []), info])
  }
  const drawn: [Process, string][] = []
  const walk = (parent: number | null, trail: string): void => {
    const kids = children.get(parent) ?? []
    kids.forEach((kid, at) => {
      const later = at < kids.length - 1
      drawn.push([kid, parent === null ? '' : trail + constants.BRANCH])
      walk(kid.id.pid, parent === null ? '' : trail + (later ? constants.BAR : constants.GAP))
    })
  }
  walk(null, '')
  return drawn
}

/**
 * List processes with procps's selection and `-o` columns. The machines are
 * scanned first, so what a program started there shows as processes of its
 * own. Without `-o` the columns are `PID MACHINE CMD`
 * (`constants.PLAIN`); `-o` lays out procps-ng 4.0.4's columns, every key a
 * process can answer (`constants.COLUMNS`), `machine` among them;
 * a header row prints unless every header is empty. BSD `f` and `--forest`
 * draw each command under its parent's. A `-p` number is a pid as `ps` shows
 * it; a `-C` name selects the processes whose command name, its first 15
 * bytes as the kernel keeps it, is the name cut the same way; a cut that
 * splits a character selects nothing. `-p` and `-C` add up. Selecting nothing (`-p` of an absent PID) exits 1, as
 * procps does, and an option error is procps's message and usage. A process
 * has no CPU, RSS or TTY accounting, and ps never broadens the profile's
 * view.
 *
 * The daemon running the line holds the workspace's lease, so its processes
 * are every one the workspace has.
 */
export async function handlePs(
  jobTable: JobTable,
  parts: string[],
  session: SessionState | null = null,
  _view: SessionView | null = null,
): Promise<RedirectResult> {
  const cmdStr = parts.join(' ')
  let options: PsOptions
  try {
    options = parsePs(parts.slice(1))
  } catch (err) {
    return jobResult(cmdStr, `error: ${(err as Error).message}\n${constants.USAGE}`, 1)
  }
  const sid = sessionOf(session)
  const named = namedMachines(jobTable.processes, options.machine)
  const asleep = await jobTable.processes.scan(named, named !== null)
  const every = options.all || (options.pids.size === 0 && options.names.size === 0)
  const [listed, running] = asBashRunsThem(
    jobTable.processes.visible(sid, grantsOf(session)),
    cmdStr,
    currentCaller().process?.record ?? null,
    jobTable.processes.lastPid + 1,
    session?.lineNode != null && endsLine(session.lineNode),
    currentCaller().traits,
  )
  const rows = listed.filter(
    (info) =>
      (every || options.pids.has(shownPid(info)) || options.names.has(comm(info))) &&
      onMachine(info, options.machine),
  )
  const columns = options.columns.length > 0 ? options.columns : constants.PLAIN
  const keys = columns.map(([key]) => key)
  const ctx: PsContext = {
    now: systemNow(),
    zone: zoneFromEnv(session?.env),
    identity: { profile: session?.profile ?? null },
    sessionId: sid,
    shellPid: session?.shellPid ?? null,
    running: running?.id.pid ?? null,
    shown: new Map(listed.map((info) => [info.id.pid, shownPid(info)])),
  }
  const drawn: [Process, string][] = options.forest
    ? forest(rows)
    : [...rows].sort((a, b) => a.id.pid - b.id.pid).map((info) => [info, ''])
  const lines = drawn.map(([info, branch]) =>
    psRow(
      keys,
      keys.map((key) => psCell(key, info, ctx, branch)),
    ),
  )
  if (columns.some(([, header]) => header !== ''))
    lines.unshift(
      psRow(
        keys,
        columns.map(([, header]) => header),
      ),
    )
  const code = rows.length > 0 ? 0 : 1
  const out = encodeText(lines.length > 0 ? lines.join('\n') + '\n' : '')
  const err = encodeText([...asleep].sort(compareCodePoints).map(asleepNote).join(''))
  return [
    out,
    new IOResult({ exitCode: code, stderr: err.length > 0 ? err : null }),
    new ExecutionNode({ command: cmdStr, exitCode: code, stderr: err }),
  ]
}

/**
 * What `ps` says of a machine it left asleep: its rows are as last scanned,
 * and which option scans it. Mirrors Python's `_asleep_note`.
 */
function asleepNote(machine: string): string {
  const name = machine.slice(machine.lastIndexOf(':') + 1)
  return `ps: ${machine}: asleep, rows as last scanned (ps --machine ${name} scans it)\n`
}
