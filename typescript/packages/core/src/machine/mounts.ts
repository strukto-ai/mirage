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
  currentCaller,
  getCurrentSession,
  bindCaller,
  type Caller,
} from '../context/session_context.ts'
import { strerrorOf } from '../errors/fs.ts'
import { rstripSlash, stripSlash } from '../utils/slash.ts'
import { singleQuote } from '../utils/quote.ts'
import { compareCodePoints } from '../utils/sort.ts'
import { abortable, mergeSignals } from '../utils/abort.ts'
import { runDetached } from '../utils/async_context.ts'
import { SERVED_BY } from '../mount/changes.ts'
import type { ServedPrefix, UpperServe } from '../mount/types.ts'
import type { MachineChanges } from './sync/upper.ts'
import { ruleTable } from '../rs/policy.ts'
import { FileType } from '../types.ts'
import { readerOf, type Files } from '../workspace/files.ts'
import type { MountRow } from '../workspace/types.ts'
import type { SessionState } from '../workspace/session/session.ts'
import { ruleToDict } from '../workspace/session/serialize.ts'
import { Outcome, Scope } from '../policy/types.ts'
import { refusedRun, restrictedMountsFor, type WorkspaceBinding } from '../runtime/binding.ts'
import { CANNOT_EXECUTE_STATUS } from '../shell/constants.ts'
import type { MachinePipe, MountType, Transport } from './types.ts'
import type { OutputFn, PipeWriter, RunAnswer, RunResult } from '../runtime/types.ts'
import {
  APFS_UTIL,
  DARWIN_ADMIN_STATUS,
  DARWIN_MOUNT_GUARD,
  DARWIN_PATH,
  DARWIN_POINT_MARK,
  FSPROTO_SERVER_HINT,
  MACFUSE_KIND,
  MIRAGE_FUSE_FIND,
  MIRAGE_FUSE_HINT,
  MIRAGE_FUSE_LINE,
  MOUNT_GUARD,
  MOUNT_POLL_SECONDS,
  MOUNT_WAIT_SECONDS,
  PIPE_SERVER_HINT,
  SERVED_KINDS,
  SSH_ON_MAC,
  SSHFS_HINT,
  SSHFS_LINE,
  SSHFS_LINKS_OPTION,
  SSHFS_OPTIONS,
  SSHFS_UNSIZED_OPTIONS,
  SSHFS_SOURCE_PREFIX,
  SYNTHETIC_CONF,
  UNMOUNT_WAIT_SECONDS,
  VIEW_KEYS,
  machineDirLine,
  mountField,
} from './constants.ts'
import { rstripChars } from '../utils/text.ts'
import { getLogger } from '../utils/log.ts'

const logger = getLogger('mirage.machine.mounts')

/**
 * A served prefix's file server, as `session`: `mount/sftp`'s PipeServer
 * for sshfs, `mount/fsproto`'s FsprotoServer for mirage-fuse.
 */
export interface PipeServer {
  /** Answer the client's requests on its pipe until it closes it. */
  serve(reader: ReadableStream<Uint8Array>, writer: PipeWriter): Promise<void>
  /** Land every write the client has been told is done; the path and error of each landing that failed since the last sync. */
  sync(): Promise<[string, unknown][]>
  /** Wait until the client has applied every change noted so far, false when it did not answer in time; sshfs keeps nothing to apply them to. */
  begin?(): Promise<boolean>
  /** What the client asked for since this last told it, as a line for a log, null for nothing; sshfs's server counts none. */
  asked?(): string | null
}

const pipeServers = new Map<Transport, Parameters<typeof registerPipeServer>[1]>()

/**
 * Where a host puts the file server a served prefix's pipe runs for a
 * transport: as `session`, each request run by `run`. Importing
 * `mount/sftp` registers sshfs's, `mount/fsproto` mirage-fuse's; the
 * browser, which cannot run ssh2, registers none.
 */
export function registerPipeServer(
  transport: Transport,
  make: (
    files: Files,
    session: SessionState,
    run: (op: () => Promise<void>) => Promise<void>,
    served: ServedPrefix,
  ) => PipeServer,
): void {
  pipeServers.set(transport, make)
}

const DECODER = new TextDecoder()
const ENCODER = new TextEncoder()
/**
 * What a served machine shows `session`: its record's `VIEW_KEYS`. Each SSH
 * login, port forward and reconnect is a session of its own, so a machine
 * compares views, not sessions: one whose view matches the session it first
 * served runs there too, and that session stays the one compared against. Keys compare in any order, as Python's dicts do.
 *
 * Its decisions are the answers a served op could meet: each session-scope
 * allow, by rule, and each question or once answer about an op, by the session
 * holding it, so no sibling shares a view while one is open. Session-scope
 * denials and asks about a command or a line never answer a served op.
 */
function viewOf(session: SessionState): string {
  const grants = new Set(
    session.decisions
      .filter(
        (d) =>
          (d.scope === Scope.SESSION && d.outcome === Outcome.ALLOW) ||
          (d.scope === Scope.ONCE && d.command === '' && d.cwd === ''),
      )
      .map((d) =>
        JSON.stringify(
          d.scope === Scope.SESSION ? ruleToDict(d.rule) : [d.sessionId, d.id],
          keysInOrder,
        ),
      ),
  )
  const record = session.toDict(false)
  record.decisions = [...grants].sort(compareCodePoints)
  return JSON.stringify(
    VIEW_KEYS.map((key) => record[key] ?? null),
    keysInOrder,
  )
}

function keysInOrder(_key: string, value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

const OCTAL_ESCAPE = /\\([0-7]{3})/g

function octalChar(_match: string, digits: string): string {
  return String.fromCharCode(parseInt(digits, 8))
}

/**
 * Each mountpoint a `/proc/mounts` lists, with its source and type. The
 * kernel escapes a space in a source or path as `\040`; that is undone. A
 * point mounted twice keeps the later (top) entry.
 */
export function mountTable(text: string): Map<string, [string, string]> {
  const table = new Map<string, [string, string]>()
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/)
    const [source, point, kind] = fields
    if (source !== undefined && point !== undefined && kind !== undefined) {
      table.set(point.replace(OCTAL_ESCAPE, octalChar), [
        source.replace(OCTAL_ESCAPE, octalChar),
        kind,
      ])
    }
  }
  return table
}

/**
 * The Mac line that prints `mount`'s table, then each of `prefixes` behind
 * `DARWIN_POINT_MARK` with the real path a mount on it shows at, as macOS
 * resolves links (`/tmp` to `/private/tmp`). It reads each prefix's link
 * and parent, never the prefix, so a stalled mount cannot hang it. Mirrors
 * Python's `darwin_table_line`.
 *
 * @param prefixes the prefixes to resolve.
 */
export function darwinTableLine(prefixes: readonly string[]): string {
  const words = prefixes.map((prefix) => singleQuote(prefix)).join(' ')
  return (
    `PATH=${DARWIN_PATH}; mount || exit 1; for p in ${words}; do q=$p; ` +
    '[ -L "$q" ] && { t=$(readlink -- "$q"); ' +
    'case $t in /*) q=$t;; *) q=${q%/*}/$t;; esac; }; ' +
    'd=$(cd -- "${q%/*}/" 2>/dev/null && pwd -P) || d=${q%/*}; ' +
    `printf '\\036point %s\\t%s\\n' "$p" "\${d%/}/\${q##*/}"; done`
  )
}

/**
 * The prefixes a Mac's `mount` table may show `name`'s mounts at: for each row
 * whose source is `<name>-<instance>-<n>:<prefix>`, every prefix the row reads
 * as before one of its ` on /`, as a prefix can hold one too. The table read at
 * those prefixes keeps the one mounted. Mirrors Python's `darwin_left`.
 *
 * @param text `mount`'s output.
 * @param name the sources' name (`sourceName`).
 */
export function darwinLeft(text: string, name: string): Set<string> {
  const left = new Set<string>()
  for (const line of text.split('\n')) {
    if (!line.startsWith(`${name}-`)) continue
    const rest = /^[0-9a-f]{8}-[0-9]+:(\/.*)$/.exec(line.slice(name.length + 1))?.[1] ?? ''
    for (let at = rest.indexOf(' on /'); at > 0; at = rest.indexOf(' on /', at + 1)) {
      left.add(rest.slice(0, at))
    }
  }
  return left
}

/**
 * `mountTable` for what `darwinTableLine` printed: each prefix's source and
 * type, by the real path it mounts at, and each prefix's real path, `known`
 * among them. A row is matched by that path, as a source can hold ` on /`;
 * the last row at a path wins. Mirrors Python's `darwin_mount_table`.
 *
 * @param text the line's output.
 * @param known real paths resolved before, by prefix.
 */
export function darwinMountTable(
  text: string,
  known: ReadonlyMap<string, string>,
): [Map<string, [string, string]>, Map<string, string>] {
  const lines = text.split('\n')
  const points = new Map(known)
  for (const line of lines) {
    if (!line.startsWith(DARWIN_POINT_MARK)) continue
    const rest = line.slice(DARWIN_POINT_MARK.length)
    const tab = rest.indexOf('\t')
    points.set(tab < 0 ? rest : rest.slice(0, tab), tab < 0 ? '' : rest.slice(tab + 1))
  }
  const rows = new Map<string, [string, string]>()
  for (const [prefix, point] of points) {
    const marker = ` on ${point} (`
    for (const line of lines) {
      const at = line.lastIndexOf(marker)
      if (at < 0 || line.startsWith(DARWIN_POINT_MARK)) continue
      const kind = rstripChars(line.slice(at + marker.length).split(',')[0] ?? '', ')')
      rows.set(prefix, [line.slice(0, at), kind])
    }
  }
  return [rows, points]
}

/** The mountpoints a machine could hold of `prefixes`. */
function mountPaths(prefixes: Iterable<string>): Set<string> {
  const paths = new Set<string>()
  for (const prefix of prefixes) paths.add(rstripSlash(prefix))
  paths.delete('')
  paths.delete('/dev')
  return paths
}

/**
 * The prefixes a machine mounts: each one under no other. A prefix under
 * another is served through it. The root and the workspace's devices are
 * left out: a machine's `/` and `/dev` are its own, and nothing can be
 * mounted over them.
 */
export function topPrefixes(prefixes: Iterable<string>): string[] {
  const tops: string[] = []
  for (const prefix of [...mountPaths(prefixes)].sort(compareCodePoints)) {
    if (!tops.some((top) => prefix.startsWith(top + '/'))) tops.push(prefix)
  }
  return tops
}

/**
 * The prefixes ssh serves a machine: its top prefixes but those it holds
 * itself. A machine mount of the machine's own files at the path they have
 * there (`/tmp`, `"@<machine>"`) stays the machine's: serving it would cover the
 * very files it shows. A mount under one is still served at its own path.
 *
 * @param prefixes the mount prefixes the session sees.
 * @param local the prefixes held by the machine or reserved for local replicas.
 */
export function servedPrefixes(prefixes: Iterable<string>, local: Iterable<string> = []): string[] {
  const own = new Set([...local].map((p) => rstripSlash(p)))
  return topPrefixes([...prefixes].filter((p) => !own.has(rstripSlash(p))))
}

/**
 * Whether every mount the session sees at or under `prefix` sizes its files
 * without reading them. Mirrors Python's `sizes_known`.
 *
 * @param files the session's files.
 * @param prefix a served prefix.
 */
export function sizesKnown(files: Files, prefix: string): boolean {
  const base = rstripSlash(prefix)
  return readerOf(files)
    .shown()
    .filter((m) => base === '' || rstripSlash(m.prefix) === base || m.prefix.startsWith(base + '/'))
    .every((m) => m.sizesAlwaysKnown ?? false)
}

/**
 * The upper layer the client of a `sync: never` prefix keeps, in a folder of
 * its own under Mirage's folder on the machine, named for the workspace and
 * machine as its mounts are (`source` is `sourceName`), so another workspace
 * on the same machine never sees it; null for any other prefix. Mirrors
 * Python's `upper_of`.
 */
export function upperOf(
  binding: WorkspaceBinding,
  prefix: string,
  folder: string,
  source: string,
): UpperServe | null {
  const changes = binding.machineChanges?.(prefix) ?? null
  if (changes === null) return null
  return { dir: `${folder}/upper/${source}/${escapeName(rstripSlash(prefix) || '/')}`, changes }
}

/** `text` with each byte of a character outside `[A-Za-z0-9-]` written `_xx`. */
function escapeName(text: string): string {
  return text.replace(/[^A-Za-z0-9-]/gu, (c) =>
    [...ENCODER.encode(c)].map((b) => `_${b.toString(16).padStart(2, '0')}`).join(''),
  )
}

/**
 * The name the sshfs sources of one machine entry of a workspace start
 * with: `mirage-<workspace id>.<machine>`, each escaped (`escapeName`) so no
 * two pairs share a name, `.` never occurs inside either, and the name
 * stays one word in `/proc/mounts` and a shell line.
 */
export function sourceName(workspaceId: string, machine: string): string {
  return `${SSHFS_SOURCE_PREFIX}${escapeName(workspaceId)}.${escapeName(machine)}`
}

/**
 * The machine command that lazily unmounts `prefix` while `source` is the
 * mount on top of it, so one run late, after the prefix was served again,
 * leaves the new mount be. It fails when the mount table cannot be read.
 */
export function unmountLine(prefix: string, source: string): string {
  const path = singleQuote(prefix)
  return (
    `M=${singleQuote(mountField(prefix))} S=${singleQuote(mountField(source, true))} awk ` +
    `'BEGIN { m = ENVIRON["M"]; s = ENVIRON["S"] } ` +
    `$2 == m { f = ($1 == s) } END { exit !f }' /proc/mounts; ` +
    `case $? in 0) fusermount3 -uz ${path} || fusermount -uz ${path};; 1) ;; *) false;; esac`
  )
}

/**
 * `unmountLine` on a Mac: forced, as macOS cannot detach a mount lazily, at
 * the mount's real path, reading what `mount` prints. Mirrors Python's
 * `darwin_unmount_line`.
 */
function darwinUnmountLine(point: string, source: string): string {
  const path = singleQuote(point)
  return (
    `if t=$(/sbin/mount); then printf '%s\\n' "$t" | ` +
    `P=${path} S=${singleQuote(source)} awk ` +
    `'BEGIN { p = " on " ENVIRON["P"] " ("; s = ENVIRON["S"] p } ` +
    `index($0, p) { f = (index($0, s) == 1) } END { exit !f }'; ` +
    'else (exit 2); fi; ' +
    `case $? in 0) umount -f ${path} 2>/dev/null || ` +
    `diskutil unmount force ${path};; 1) ;; *) false;; esac`
  )
}

/**
 * The Mac line that makes `prefix` a folder to mount on and prints its real
 * path. A prefix whose top folder is missing from macOS's read-only root
 * (`/data`) becomes a `/etc/synthetic.conf` link to the same name under
 * `root`, made with `sudo -n`; without it the line exits
 * `DARWIN_ADMIN_STATUS`. Mirrors Python's `darwin_mountpoint_line`.
 *
 * @param prefix the workspace prefix.
 * @param root the folder the links lead into.
 */
function darwinMountpointLine(prefix: string, root: string): string {
  const admin = String(DARWIN_ADMIN_STATUS)
  return (
    `PATH=${DARWIN_PATH}; p=${singleQuote(prefix)}; r=${singleQuote(root)}; ` +
    'if ! mkdir -p -- "$p" 2>/dev/null; then t=${p#/}; t=/${t%%/*}; ' +
    'if [ -e "$t" ] || [ -L "$t" ]; then mkdir -p -- "$p"; exit 1; fi; ' +
    'mkdir -p -- "$r$t" || exit 1; ' +
    `sudo -n true 2>/dev/null || exit ${admin}; ` +
    `e=$(printf '%s\\t%s' "\${t#/}" "\${r#/}$t"); ` +
    `grep -qxF -- "$e" ${SYNTHETIC_CONF} 2>/dev/null || ` +
    `{ printf '%s\\n' "$e" | ` +
    `sudo -n tee -a ${SYNTHETIC_CONF} >/dev/null; } ` +
    `|| exit ${admin}; ` +
    `sudo -n ${APFS_UTIL} -t >/dev/null 2>&1; ` +
    `[ -L "$t" ] || exit ${admin}; ` +
    'mkdir -p -- "$p" || exit 1; fi; cd -- "$p" && pwd -P'
  )
}

/**
 * The pipe command that mounts `source` at `prefix` with sshfs, its errors in
 * `log`. It passes SSHFS_LINKS_OPTION only when the machine's sshfs names it in
 * its help, which reads no input, so the pipe's stream is sshfs's alone. Each
 * file shows as the machine user's own, as on a disk that user mounted: the
 * host's uid means nothing there, and git refuses a repository another user
 * owns. The modes stay the workspace's. When a mount under `prefix` cannot
 * size its files (`sized` false) the kernel keeps no attributes
 * (SSHFS_UNSIZED_OPTIONS). Mirrors Python's `sshfs_line`.
 */
export function sshfsLine(source: string, prefix: string, log: string, sized = true): string {
  const options = sized ? SSHFS_OPTIONS : SSHFS_UNSIZED_OPTIONS
  return (
    `o=${options}; case "$(sshfs -h 2>&1)" in ` +
    `*${SSHFS_LINKS_OPTION}*) o="$o,${SSHFS_LINKS_OPTION}";; esac; ` +
    'u=$(id -u 2>/dev/null) && g=$(id -g 2>/dev/null) && o="$o,uid=$u,gid=$g"; ' +
    `exec sshfs -f -o "$o" ${singleQuote(source)} ${singleQuote(prefix)} ` +
    `2>${singleQuote(log)}`
  )
}

/**
 * The pipe command that mounts `source` at `prefix` with mirage-fuse, found
 * in Mirage's folder on the machine or on its PATH (`MIRAGE_FUSE_FIND`),
 * its errors in `log`. Its stdin and stdout are the fsproto stream. Mirrors
 * Python's `mirage_fuse_line`.
 */
export function mirageFuseLine(source: string, prefix: string, log: string): string {
  return (
    `${MIRAGE_FUSE_FIND}exec "$f" serve ${singleQuote(source)} ${singleQuote(prefix)} ` +
    `2>${singleQuote(log)}`
  )
}

/** Why a line did not run: the machine no longer holds `prefix`. */
function unmounted(provider: string, prefix: string): string {
  return `${provider}: ${prefix} is no longer mounted in the machine (did it restart?); the line did not run`
}

/**
 * Why a line did not run: the machine's file client did not confirm in time
 * that it dropped what the workspace changed under `prefix`. Mirrors
 * Python's `unconfirmed`.
 */
function unconfirmed(provider: string, prefix: string): string {
  return `${provider}: the machine did not confirm the workspace's changes under ${prefix} in time; the line did not run`
}

/**
 * Why a Mac cannot have `prefix` yet, with the commands an administrator
 * runs there once (`darwinMountpointLine`). Mirrors Python's
 * `darwin_admin_hint`.
 *
 * @param provider the machine's provider, for the message.
 * @param prefix the workspace prefix.
 * @param root the folder the link leads into.
 */
export function darwinAdminHint(provider: string, prefix: string, root: string): string {
  const top = '/' + (stripSlash(prefix).split('/')[0] ?? '')
  return (
    `${provider}: ${prefix} needs a folder ${top}, and macOS keeps its root ` +
    'folder read-only; make it once as an administrator on the Mac, ' +
    "then run the line again: printf '%s\\t%s\\n' " +
    `${singleQuote(top.slice(1))} ${singleQuote(root.slice(1) + top)} ` +
    `| sudo tee -a ${SYNTHETIC_CONF} && sudo ${APFS_UTIL} -t`
  )
}

/**
 * The machine command that exits 0 while a program runs with `source` as
 * one of its arguments, as an sshfs serving it does, 1 once none does, and
 * 2 when it read no process at all. It reads `/proc`, never the mount, so a
 * mount whose server stalled cannot hang it, and hands awk the source in
 * its environment, never an argument, so the check never finds itself. A
 * newline inside an argument becomes `\001` on both sides, apart from the
 * NUL that ends each argument.
 */
export function runningLine(source: string): string {
  return (
    "cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0\\n' '\\n\\001' | " +
    `S=${singleQuote(source.replaceAll('\n', '\x01'))} awk ` +
    `'BEGIN { s = ENVIRON["S"] } $0 == s { f = 1 } END { exit f ? 0 : NR ? 1 : 2 }'`
  )
}

/**
 * `runningLine` on a Mac, which has no `/proc`: it reads `ps` and finds
 * `source` as one of a program's space-separated words. Mirrors Python's
 * `darwin_running_line`.
 */
export function darwinRunningLine(source: string): string {
  return (
    'ps -axww -o pid=,command= 2>/dev/null | ' +
    `S=${singleQuote(source)} awk ` +
    `'BEGIN { s = " " ENVIRON["S"] " " } { n++ } ` +
    `index(" " $0 " ", s) { f = 1 } END { exit f ? 0 : n ? 1 : 2 }'`
  )
}

/**
 * The machine command that kills every program with `source` as one of its
 * arguments, as an sshfs serving it has, reading `/proc` as `runningLine`
 * does, so it never kills itself. SIGKILL: what the server never answered
 * can no longer land, and only the daemon's death frees a program blocked
 * on the mount. It fails when a kill failed and its program still runs.
 */
export function killLine(source: string): string {
  return (
    "r=0; for p in /proc/[0-9]*; do tr '\\0\\n' '\\n\\001' <\"$p/cmdline\" 2>/dev/null | " +
    `S=${singleQuote(source.replaceAll('\n', '\x01'))} awk ` +
    `'BEGIN { s = ENVIRON["S"] } $0 == s { f = 1 } END { exit !f }' && ` +
    '{ kill -KILL "${p#/proc/}" 2>/dev/null || [ ! -d "$p" ] || r=1; }; done; [ "$r" = 0 ]'
  )
}

/**
 * `killLine` on a Mac, finding programs as `darwinRunningLine` does.
 * Mirrors Python's `darwin_kill_line`.
 */
export function darwinKillLine(source: string): string {
  return (
    'r=0; for p in $(ps -axww -o pid=,command= 2>/dev/null | ' +
    `S=${singleQuote(source)} awk ` +
    `'BEGIN { s = " " ENVIRON["S"] " " } ` +
    `index(" " $0 " ", s) { print $1 }'); do ` +
    'kill -KILL "$p" 2>/dev/null || ! ps -p "$p" >/dev/null 2>&1 || r=1; done; [ "$r" = 0 ]'
  )
}

function said(bytes: Uint8Array | null): string {
  return bytes === null ? '' : DECODER.decode(bytes).trim()
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

interface Served {
  // The sshfs's source, its own to this serve.
  source: string
  pipe: MachinePipe
  server: PipeServer
  // Settles when the server ends, never rejecting: `failure` says why.
  serving: Promise<void>
  ended: boolean
  // Whether a lost connection ended it, its mount maybe still listed.
  cut: boolean
  failure: Error | null
  // Its pipe's stop and the server's end, once begun (`end`).
  ending: Promise<void> | null
}

/**
 * Whether `source`, mounted at `prefix`, has the shape every workspace gives
 * the mounts it serves, `<name>-<instance>-<n>:<prefix>`, so a Mac's macFUSE
 * mount, whose type names no program, can be told for one of Mirage's.
 * Mirrors Python's `mirage_source`.
 *
 * @param source a mount's source.
 * @param prefix its mountpoint.
 */
export function mirageSource(source: string, prefix: string): boolean {
  if (!source.endsWith(`:${prefix}`)) return false
  return /.-[0-9a-f]{8}-[0-9]+$/.test(source.slice(0, source.length - prefix.length - 1))
}

/**
 * The workspace prefixes one machine sees, by its `mountType`.
 *
 * `ssh`: every prefix the session sees is served from the host over SFTP,
 * and the machine mounts each with `sshfs -o passive` on a pipe the
 * provider holds open, so every file op in the machine is an op of the
 * session, held to its hides, modes and policies. `fuse`: a mirage in the
 * machine serves its prefixes itself and the host serves none. `both`: a
 * prefix the machine already mounts is its own, and the host serves the
 * rest. A prefix the machine serves itself is out of the session's rules'
 * reach, so a line is refused while a hide, rule or mode cap covers
 * anything under one, hidden mounts included.
 *
 * Each line first brings the mounts in step with the workspace: a mount
 * added or shown since is served, one hidden is dropped, and a server
 * that ended is started again. While a rule reaches under a prefix, the
 * machine's own mounts are read again for each line, so one it mounted
 * since is refused too. A server runs outside the line that started it,
 * so it answers as the session alone and never with a grant that line was
 * given. What the host serves shows one session's view, and a program a line starts may outlive it, so under `ssh` and
 * `both` the machine belongs to the first session it serves or runs a line
 * for, until it is closed: a line of another session is refused rather
 * than shown, or showing, the first one's view, and so is a session made
 * again under the same id, which a program the first one started could
 * otherwise read through. Under `fuse` the host serves nothing, and any
 * session may run.
 *
 * Each sshfs source names the workspace and machine entry serving it, the
 * instance and the serve (`mirage-<workspace id>.<machine>-<instance>-<n>:<prefix>`,
 * `sourceName`), so an instance unmounts only its own, and kills only the
 * sshfs of a server that ended, never one a later instance serves: a prefix another sshfs still serves, as another workspace, or
 * another machine entry on the same machine, does, refuses the line (1)
 * rather than being taken, and one whose sshfs has gone is unmounted and
 * served. A prefix whose sshfs carries this entry's own name but which this
 * instance does not serve was left by an instance before a restart: its
 * sshfs is killed, the prefix unmounted and served again. Workspace ids must
 * therefore be unique among live workspaces, and stable across a restart
 * for it to take its mounts back. A workspace with no id names its sources
 * at random. The session that owns the machine is held in memory, so after
 * a restart the first session to run a line owns it again.
 *
 * A machine may restart between a line's admit and its exec and come back
 * without its mounts, so each line runs under `MOUNT_GUARD`, which checks
 * every mount it holds in the boot the program runs in and exits 126 with
 * nothing run when one is gone. The next line reads the mounts again: what
 * the host served is served again, and while a mount of the machine's own
 * is gone lines are refused (126) until the machine mounts it again, rather
 * than served over by the host. Under `fuse` the mounts are read on every
 * line until the machine holds every prefix, so one it mounts late is
 * guarded too.
 */
export class MachineMounts {
  private session: SessionState | null = null
  // Each running line's write admission, and the served requests running on it.
  private readonly lines: (Pick<Caller, 'stop' | 'writeHeld'> & { lent: Set<Promise<void>> })[] = []
  private readonly served = new Map<string, Served>()
  private seen: string | null = null
  // The machine's own mounts as last read, and each prefix held since.
  private own = new Map<string, [string, string]>()
  private owned = new Set<string>()
  // What each served prefix was laid over (as JSON), shown again once its server ends.
  private readonly under = new Map<string, string>()
  // Whether each prefix sshfs serves held only mounts that size their files
  // when it was served: its options are fixed from then on.
  private readonly sized = new Map<string, boolean>()
  // The machine changes each prefix's mount kept when it was served, null
  // for a mount that is not `sync: never`: a mount replaced at the same
  // prefix is served again.
  private readonly changes = new Map<string, MachineChanges | null>()
  private lock: Promise<unknown> = Promise.resolve()
  private readonly random = `${SSHFS_SOURCE_PREFIX}${crypto.randomUUID().replaceAll('-', '')}`
  private name = this.random
  // The prefixes served so far, numbering each sshfs's source, and each source started.
  // The instance's own token in each, so a kill an earlier instance left
  // running reaches none of this one's.
  private readonly instance = crypto.randomUUID().replaceAll('-', '').slice(0, 8)
  private serves = 0
  private readonly sources = new Set<string>()
  // Whether each top prefix is a directory, read once per mount: keyed by
  // the mount's row, which the registry builds anew whenever its mounts change.
  private readonly directories = new Map<string, { row: MountRow | null; directory: boolean }>()
  // Each kill of an ended server's sshfs still running, which close stops.
  private readonly kills = new Set<AbortController>()
  // Each source a lost connection cut, with its prefix, until its kill went
  // through.
  private readonly cut = new Map<string, string>()
  // Each dropped prefix whose unmount has not gone through, with the source
  // it unmounts, which close unmounts if still on top.
  private readonly detach = new Map<string, string>()
  // When each served sshfs source's mount began keeping answers, so a change
  // made before it is not waited out.
  private since = new Map<string, number>()
  // Whether the machine is a Mac, asked once; there each prefix the table is
  // read for, and the real path each mounts at.
  private darwin: boolean | null = null
  private readonly looked = new Set<string>()
  private readonly points = new Map<string, string>()

  /**
   * @param provider the machine's provider, for messages.
   * @param machine the machine's name, its key under `machines:`.
   * @param mountType ssh, mirage, own or both.
   * @param run runs one setup command in the machine.
   * @param openPipe starts a command in the machine with its stdin and
   *   stdout held open.
   * @param working whether Mirage has work on the machine now; omitted
   *   counts it as always working.
   * @param readAhead the machine's `readAhead` in bytes, which each
   *   mirage-fuse is told; null leaves it to mirage-fuse.
   * @param readAheadTotal the machine's `readAheadTotal` in bytes, told the
   *   same way.
   * @param readAheadAdapts the machine's `readAheadAdapts`, told the same
   *   way.
   */
  constructor(
    private readonly provider: string,
    private readonly machine: string,
    private readonly mountType: MountType,
    private readonly run: (line: string, signal?: AbortSignal) => Promise<RunAnswer>,
    private readonly openPipe: (command: string) => Promise<MachinePipe>,
    private readonly working: () => boolean = () => true,
    private readonly readAhead: number | null = null,
    private readonly readAheadTotal: number | null = null,
    private readonly readAheadAdapts: boolean | null = null,
  ) {}

  get fileEffectsDispatched(): boolean {
    return this.mountType === 'ssh' || this.mountType === 'mirage'
  }

  /** How the host serves its prefixes: sshfs under `ssh`, mirage-fuse otherwise. */
  private get transport(): Transport {
    return this.mountType === 'ssh' ? 'ssh' : 'mirage'
  }

  /**
   * The type the machine's mount table gives a prefix the host serves:
   * macFUSE's on a Mac.
   */
  private get kind(): string {
    if (this.darwin === true) return MACFUSE_KIND
    return this.transport === 'ssh' ? 'fuse.sshfs' : 'fuse.mirage'
  }

  /** The program that mounts a prefix the host serves, for messages. */
  private get program(): string {
    return this.transport === 'ssh' ? 'sshfs' : 'mirage-fuse'
  }

  /** Whether the host serves every prefix, none being the machine's own. */
  private get servesAll(): boolean {
    return this.mountType === 'ssh' || this.mountType === 'mirage'
  }

  /**
   * Refuse a line by the rules that need nothing from the machine, so a
   * refused line never reaches it: one from a cwd other than `/` that ssh
   * serves no mount for (126), and one under rules that name paths or a
   * mount, which this transport cannot enforce (126). Null when the line may
   * go on to `validate`. A refusal says why on `errors`. A refused line is
   * recorded for `sync` here, and one that goes on by `validate`, so each
   * line's `sync` finds its own. Mirrors Python's
   * `MachineMounts.local_refusal`.
   */
  async localRefusal(
    binding: WorkspaceBinding | null,
    cwd: string,
    errors: OutputFn,
  ): Promise<RunResult | null> {
    const files = binding?.files ?? null
    const getSession = binding?.getSession ?? null
    const mountPrefixes = binding?.mountPrefixes ?? null
    if (binding === null || files === null || getSession === null || mountPrefixes === null) {
      throw new Error(`${this.provider}: mountType needs the machine in a workspace`)
    }
    const seen = rstripSlash(cwd)
    const local = binding.machinePrefixes(this.machine)
    if (
      this.servesAll &&
      seen !== '' &&
      ![...servedPrefixes(mountPrefixes(), local), ...local]
        .map((p) => rstripSlash(p))
        .some((p) => seen === p || seen.startsWith(`${p}/`))
    ) {
      this.holdLine()
      await errors(
        new TextEncoder().encode(
          `${this.provider}: the machine cannot see the working directory ${seen}; cd into a mount first\n`,
        ),
      )
      return { exitCode: CANNOT_EXECUTE_STATUS }
    }
    const rules = getCurrentSession()?.commands
    if (
      rules != null &&
      ruleTable(rules).some((rule) => (rule.paths?.length ?? 0) > 0 || rule.mount)
    ) {
      this.holdLine()
      return refusedRun(
        this.provider,
        'this file transport cannot enforce program-specific path rules',
        errors,
      )
    }
    return null
  }

  /** Record the running line for `sync`, which lets it go. */
  private holdLine(): void {
    const { stop, writeHeld } = currentCaller()
    this.lines.push({ stop, writeHeld, lent: new Set() })
  }

  /**
   * Refuse what `localRefusal` refuses again, against the mounts as they are
   * once the machine is reached, then record the line for `sync`, bring the
   * mounts in step, and refuse a line that may not run: one the session's
   * restrictions reach past the dispatcher, as a policy refuses it (126), one
   * the machine cannot serve because another session or another sshfs holds
   * it, or another mount covers it (1), and one over a mount of the machine's
   * own that is gone (126). Null when the line may run, which first waits out
   * what the machine's kernel may still hold of a change another made under
   * what it is served. A refusal says why on `errors`.
   */
  async validate(
    binding: WorkspaceBinding | null,
    cwd: string,
    errors: OutputFn,
    signal?: AbortSignal,
  ): Promise<RunResult | null> {
    const early = await this.localRefusal(binding, cwd, errors)
    if (early !== null) return early
    const refuse = async (said: string, exitCode: number): Promise<RunResult> => {
      await errors(new TextEncoder().encode(said))
      return { exitCode }
    }
    const files = binding?.files ?? null
    const getSession = binding?.getSession ?? null
    const mountPrefixes = binding?.mountPrefixes ?? null
    if (binding === null || files === null || getSession === null || mountPrefixes === null) {
      throw new Error(`${this.provider}: mountType needs the machine in a workspace`)
    }
    const current = getCurrentSession()
    if (current === null) {
      throw new Error(
        `${this.provider}: mountType serves a session's view, and this line runs as none`,
      )
    }
    this.holdLine()
    const begun = binding.changes?.now() ?? 0
    const local = binding.machinePrefixes(this.machine)
    const refusal = await this.locked(async () => {
      const id = binding.processes?.workspaceId ?? ''
      if (this.served.size === 0) this.name = id === '' ? this.random : sourceName(id, this.machine)
      const served = this.session
      const session = getSession(current.sessionId)
      if (served !== null && served !== session && viewOf(served) !== viewOf(session)) {
        const earlier = served.sessionId === current.sessionId ? 'an earlier ' : ''
        return refuse(
          `${this.provider}: this machine shows ${earlier}session ${served.sessionId}'s view ` +
            `of the workspace; give session ${current.sessionId} a machine of its own\n`,
          1,
        )
      }
      const own = new Set(local.map((p) => rstripSlash(p)))
      const every = new Set([...mountPaths(mountPrefixes())].filter((p) => !own.has(p)))
      const ruled = new Set(
        restrictedMountsFor(current, mountPrefixes()).map((prefix) => rstripSlash(prefix) || '/'),
      )
      const refused = await this.reconcile(binding, files, session, every, ruled, signal)
      if (refused !== null) return refuse(`${this.provider}: ${refused}\n`, 1)
      const lost = this.lost()
      if (lost !== null) return refuse(`${unmounted(this.provider, lost)}\n`, CANNOT_EXECUTE_STATUS)
      const unserved = this.unserved(ruled)
      if (served === null && this.mountType !== 'own' && (!unserved || this.served.size > 0)) {
        this.session = session
      }
      return unserved
        ? refusedRun(
            this.provider,
            'a mount this session restricts is not served through the dispatcher',
            errors,
          )
        : null
    })
    const changes = binding.changes
    if (refusal !== null || this.served.size === 0 || changes === null) return refusal
    if (this.transport === 'mirage') {
      const served = [...this.served]
      const confirmed = await abortable(
        Promise.all(served.map(([, { server }]) => server.begin?.() ?? Promise.resolve(true))),
        signal,
      )
      const late = served.find((_, i) => confirmed[i] === false)?.[0]
      if (late !== undefined) {
        return refuse(`${unconfirmed(this.provider, late)}\n`, CANNOT_EXECUTE_STATUS)
      }
      return null
    }
    this.since = new Map(
      [...this.served.values()].map(({ source }) => [source, this.since.get(source) ?? begun]),
    )
    await changes.waitOut(
      new Map(
        [...this.served].map(([prefix, { source }]) => [prefix, this.since.get(source) ?? begun]),
      ),
      this.machine,
      signal,
    )
    return null
  }

  /**
   * `argv` under `MOUNT_GUARD`, holding every mount the machine had at the
   * line's admit; unchanged when it had none. `missing` holds the words a
   * program the machine cannot run is reported in (`PROGRAM_CHECK`).
   */
  guarded(
    argv: readonly string[],
    missing: readonly [string, string, string] = ['', 'command not found', ''],
  ): readonly string[] {
    const held = new Map<string, [string, string]>(
      [...this.served].map(([p, entry]) => [p, [entry.source, this.kind]]),
    )
    for (const [p, entry] of this.own) held.set(p, entry)
    if (held.size === 0) return argv
    if (this.darwin === true) {
      const marks = [...held]
        .sort(([a], [b]) => compareCodePoints(a, b))
        .flatMap(([prefix, [source, kind]]) => [
          this.points.get(prefix) ?? prefix,
          source,
          kind,
          unmounted(this.provider, prefix),
        ])
      return [
        '/bin/sh',
        '-c',
        DARWIN_MOUNT_GUARD,
        'sh',
        ...missing,
        'mount',
        ...marks,
        '--',
        ...argv,
      ]
    }
    const words = [...held]
      .sort(([a], [b]) => compareCodePoints(a, b))
      .flatMap(([prefix, [source, kind]]) => [
        mountField(prefix),
        mountField(source, true),
        kind,
        unmounted(this.provider, prefix),
      ])
    return ['/bin/sh', '-c', MOUNT_GUARD, 'sh', ...missing, '/proc/mounts', ...words, '--', ...argv]
  }

  /**
   * Read the mounts again on the next line: a guarded line found one gone,
   * or its program exited as the guard does.
   */
  forget(): void {
    this.seen = null
  }

  /**
   * The connection to the machine went: a pause and resume, or a machine
   * gone. Each served prefix's pipe went with it, though its server may
   * never hear so, and a machine resumed from a snapshot still lists the
   * mount, its sshfs or mirage-fuse blocked on a pipe nobody answers. Each
   * server is ended now, within `UNMOUNT_WAIT_SECONDS`, and the next line
   * kills what served the prefix and unmounts it before serving it again.
   * Mirrors Python's `MachineMounts.disconnected`.
   */
  disconnected(): void {
    this.seen = null
    for (const [prefix, entry] of this.served) {
      if (entry.cut) continue
      entry.ended = true
      entry.cut = true
      this.cut.set(entry.source, prefix)
      void this.end(prefix, entry, true)
    }
  }

  /** Unmount every served prefix and end its SFTP server. */
  close(): Promise<void> {
    for (const kill of this.kills) kill.abort()
    this.kills.clear()
    return this.locked(async () => {
      await this.unmount()
      this.session = null
    })
  }

  /**
   * Kill and unmount every mount this machine entry of the workspace left
   * that this instance does not serve now, as the workspace is deleted: no later
   * instance comes to take them back (`reclaim`), and their sshfs or
   * mirage-fuse would hold the prefixes from every other workspace.
   */
  release(workspaceId: string): Promise<void> {
    return this.locked(async () => {
      if (this.served.size === 0) this.name = sourceName(workspaceId, this.machine)
      let present = await this.table()
      if (this.darwin === true) {
        const listed = await this.run(darwinTableLine([]))
        const left = darwinLeft(DECODER.decode(listed.stdout), this.name)
        if ([...left].some((prefix) => !this.looked.has(prefix))) {
          for (const prefix of left) this.looked.add(prefix)
          present = await this.table()
        }
      }
      const live = new Set([...this.served.values()].map((entry) => entry.source))
      const failures: unknown[] = []
      for (const [prefix, [source, kind]] of present) {
        if (SERVED_KINDS.has(kind) && this.ours(source, prefix) && !live.has(source)) {
          try {
            await this.reclaim(source, prefix)
          } catch (error) {
            failures.push(error)
          }
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, 'releasing mounts failed')
    })
  }

  /**
   * Land every write a served prefix's server has acknowledged.
   *
   * sshfs answers close(2) once the file's writes are acknowledged and
   * sends the SFTP close that lands them afterwards, so a line can end
   * before they land, and the program never hears of one that fails. This
   * lands every one, outside the line as that close would, and
   * `fileEffectsDispatched` holds. Each landing keeps the line's write
   * admission alone: a capture waiting for the line lets it through rather
   * than waiting on it. Failures it cannot hand back, the landing stopped
   * part way or its run gone, are logged.
   *
   * @param signal the run's, which stops waiting for the landing.
   * @returns one line per write that failed to land, naming its path and
   *   why.
   */
  async land(signal?: AbortSignal): Promise<string[]> {
    const { stop, writeHeld } = currentCaller()
    const lost: string[] = []
    try {
      for (const { server } of [...this.served.values()]) {
        const failed = await runDetached(() =>
          SERVED_BY.run(this.machine, () =>
            bindCaller({ ...currentCaller(), stop, writeHeld }, () => server.sync()),
          ),
        )
        for (const [path, err] of failed) lost.push(`${this.provider}: ${path}: ${strerrorOf(err)}`)
      }
    } catch (error) {
      // The line hears of none of these, and no landing reports them again.
      for (const said of lost) logger.warn?.(said)
      throw error
    }
    // A run its deadline stopped no longer waits for these.
    if (signal?.aborted === true) for (const said of lost) logger.warn?.(said)
    return lost
  }

  /**
   * Land as `land` does as the line ends, however it ended. Then the line
   * lends its admission to no more requests, and waits out the ones it lent
   * it to, so a capture never reads past one still running. What the machine
   * asked of each prefix since the last line ended is logged
   * (`FsprotoServer.asked`).
   *
   * @returns one line per write that failed to land, naming its path and
   *   why.
   */
  async sync(): Promise<string[]> {
    const { stop } = currentCaller()
    try {
      return await this.land()
    } finally {
      const index = this.lines.findIndex((held) => held.stop === stop)
      const [line] = index >= 0 ? this.lines.splice(index, 1) : []
      if (line !== undefined) await Promise.all(line.lent)
      for (const [prefix, { server }] of this.served) {
        const said = server.asked?.() ?? null
        if (said !== null) logger.debug?.(`${this.provider}: ${prefix}: ${said}`)
      }
    }
  }

  /**
   * Run one served request with the write admission of the latest line
   * running in the machine, from its `validate` to its `sync`, and none
   * between lines. A program's file op then counts as its line's, so a
   * capture waiting for that line lets it land rather than holding it while
   * the line waits on it.
   */
  private async lend(op: () => Promise<void>): Promise<void> {
    const line = this.lines.at(-1)
    if (line === undefined) return op()
    let done = (): void => undefined
    const running = new Promise<void>((resolve) => {
      done = resolve
    })
    line.lent.add(running)
    try {
      await bindCaller({ ...currentCaller(), stop: line.stop, writeHeld: line.writeHeld }, op)
    } finally {
      line.lent.delete(running)
      done()
    }
  }

  private unserved(ruled: ReadonlySet<string>): boolean {
    return [...ruled].some(
      (prefix) =>
        ![...this.served.keys()].some(
          (p) => prefix === p || prefix.startsWith(p.replace(/\/$/, '') + '/'),
        ),
    )
  }

  private locked<T>(task: () => Promise<T>): Promise<T> {
    const next = this.lock.then(task)
    this.lock = next.catch(() => undefined)
    return next
  }

  /**
   * Those of `prefixes` sshfs can mount: directories. A file mounted at a
   * path of its own, such as a `VFS.md`, stays off the machine.
   */
  private async mountable(files: Files, prefixes: string[]): Promise<string[]> {
    for (const prefix of [...this.directories.keys()]) {
      if (!prefixes.includes(prefix)) this.directories.delete(prefix)
    }
    const reader = readerOf(files)
    const out: string[] = []
    for (const prefix of prefixes) {
      const row = reader.owner(prefix)
      let known = this.directories.get(prefix)
      if (known?.row !== row) {
        known = { row, directory: await this.isDirectory(files, prefix) }
        this.directories.set(prefix, known)
      }
      if (known.directory) out.push(prefix)
    }
    return out
  }

  /**
   * Whether `prefix` is a directory. A stat that fails, such as a disk
   * mount whose folder is gone, counts as one: the prefix is served as
   * before, and the machine's own mount or the serve answers for it.
   */
  private async isDirectory(files: Files, prefix: string): Promise<boolean> {
    try {
      return (await files.stat(prefix)).type === FileType.DIRECTORY
    } catch (error) {
      logger.debug?.(`${this.provider}: could not stat ${prefix}: ${String(error)}`)
      return true
    }
  }

  /**
   * Serve what the session sees and drop what it no longer does. Returns
   * why the line may not run, a prefix another sshfs still serves or another
   * mount covers, which is left alone and nothing new served, or null once
   * in step, or with a mount of the machine's own gone, which `validate`
   * refuses.
   */
  private async reconcile(
    binding: WorkspaceBinding,
    files: Files,
    session: SessionState,
    every: Set<string>,
    ruled: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const local = binding.machinePrefixes(this.machine).map((p) => rstripSlash(p))
    const served = servedPrefixes(binding.resolver.prefixes(), local)
    const visible = this.mountType === 'own' ? [] : await this.mountable(files, served)
    const seen = JSON.stringify([[...every].sort(compareCodePoints), visible])
    const ended = [...this.served].filter(([, entry]) => entry.ended).map(([prefix]) => prefix)
    // An sshfs serving a prefix whose mounts now size their files differently
    // keeps the wrong options, so it is served again.
    const resized = [...this.served.keys()].filter(
      (p) => this.sized.has(p) && this.sized.get(p) !== sizesKnown(files, p),
    )
    const replaced = [...this.served.keys()].filter(
      (p) => (this.changes.get(p) ?? null) !== (binding.machineChanges?.(p) ?? null),
    )
    if (
      this.seen === seen &&
      ended.length === 0 &&
      resized.length === 0 &&
      replaced.length === 0 &&
      (this.servesAll || ruled.size === 0)
    ) {
      return null
    }
    this.seen = null
    for (const p of [...every, ...served, ...this.served.keys()]) this.looked.add(p)
    let present = await this.table(signal)
    for (const [p, entry] of this.served)
      if (!ended.includes(p) && (entry.ended || !present.has(p))) ended.push(p)
    const own = [...every]
      .filter(
        (p) =>
          !this.servesAll &&
          present.has(p) &&
          !this.served.has(p) &&
          !(
            SERVED_KINDS.has(present.get(p)?.[1] ?? '') &&
            (present.get(p)?.[0] ?? '').startsWith(SSHFS_SOURCE_PREFIX)
          ),
      )
      .sort(compareCodePoints)
    this.own = new Map(own.map((p) => [p, present.get(p) ?? ['', '']]))
    this.owned = new Set([...[...this.owned].filter((p) => every.has(p)), ...own])
    if (this.lost() !== null) return null
    const wanted = visible.filter((p) => !own.includes(p))
    const covered = [...this.served.keys()].sort(compareCodePoints).find((p) => {
      const entry = present.get(p)
      return (
        wanted.includes(p) &&
        entry !== undefined &&
        (entry[0] !== this.served.get(p)?.source || entry[1] !== this.kind) &&
        (!ended.includes(p) || entry[1] !== this.kind) &&
        !(ended.includes(p) && JSON.stringify(entry) === this.under.get(p))
      )
    })
    if (covered !== undefined) {
      return `another mount covers ${covered} in this machine; the line did not run`
    }
    for (const prefix of wanted) {
      const under = [...own, ...local].find((o) => o.startsWith(prefix + '/'))
      if (under !== undefined) {
        throw new Error(
          `${this.provider}: the machine mounts ${under} itself, and serving ${prefix} would cover it`,
        )
      }
    }
    const dropped = [...this.served.keys()].filter(
      (p) =>
        !wanted.includes(p) || ended.includes(p) || resized.includes(p) || replaced.includes(p),
    )
    for (const prefix of dropped) await this.drop(prefix, present, signal)
    // What a drop unmounted is gone from the machine: a prefix served again
    // records what is under it now, not its old sshfs.
    if (dropped.length > 0) present = await this.table(signal)
    const fresh = wanted.filter((p) => !this.served.has(p))
    for (const prefix of fresh) {
      if (await this.held(prefix, present, signal)) {
        return `another ${SERVED_KINDS.get(present.get(prefix)?.[1] ?? '') ?? ''} serves ${prefix} in this machine; give this workspace a machine of its own`
      }
    }
    if (fresh.length > 0) {
      const ssh = this.transport === 'ssh'
      if (ssh && this.darwin === true) {
        throw new Error(`${this.provider}: ${SSH_ON_MAC}`)
      }
      const make = pipeServers.get(this.transport)
      if (make === undefined) throw new Error(ssh ? PIPE_SERVER_HINT : FSPROTO_SERVER_HINT)
      if ((await this.run(ssh ? SSHFS_LINE : MIRAGE_FUSE_LINE, signal)).exitCode !== 0) {
        throw new Error(`${this.provider}: ${ssh ? SSHFS_HINT : MIRAGE_FUSE_HINT}`)
      }
      const folder = await this.folder(served, signal)
      const uppers = new Map(fresh.map((p) => [p, upperOf(binding, p, folder, this.name)]))
      if (ssh && [...uppers.values()].some((u) => u !== null)) {
        throw new Error(`${this.provider}: sync: never needs mirage-fuse, not sshfs`)
      }
      try {
        for (const prefix of fresh) {
          this.changes.set(prefix, uppers.get(prefix)?.changes ?? null)
          await this.serve(
            make(files, session, (op) => this.lend(op), {
              prefix,
              machine: this.machine,
              changes: binding.changes ?? null,
              watched: binding.watched,
              readAhead: this.readAhead,
              readAheadTotal: this.readAheadTotal,
              readAheadAdapts: this.readAheadAdapts,
              upper: uppers.get(prefix) ?? null,
            }),
            prefix,
            present,
            folder,
            sizesKnown(files, prefix),
            signal,
          )
        }
      } catch (err) {
        await this.unmount(signal)
        throw err
      }
    }
    if (this.mountType !== 'own' || topPrefixes(every).every((p) => own.includes(p))) {
      this.seen = seen
    }
    return null
  }

  /** Whether `source`, mounted at `prefix`, is a mount this workspace served: exactly `<name>-<instance>-<n>:<prefix>`. */
  private ours(source: string, prefix: string): boolean {
    const serve = source.slice(this.name.length + 1, source.length - prefix.length - 1)
    return /^[0-9a-f]{8}-[0-9]+$/.test(serve) && source === `${this.name}-${serve}:${prefix}`
  }

  /**
   * A mount of the machine's own it held and no longer does; the prefixes
   * held are kept only while the workspace mounts them.
   */
  private lost(): string | null {
    return [...this.owned].sort(compareCodePoints).find((p) => !this.own.has(p)) ?? null
  }

  /**
   * Whether another workspace's sshfs or mirage-fuse still serves `prefix`. A
   * Mac's macFUSE mount no workspace made is taken as served, as no program
   * can be told for its server.
   */
  private async held(
    prefix: string,
    present: ReadonlyMap<string, [string, string]>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const [source, kind] = present.get(prefix) ?? ['', '']
    if (!SERVED_KINDS.has(kind) || this.ours(source, prefix)) return false
    if (kind === MACFUSE_KIND && !mirageSource(source, prefix)) return true
    const found = await this.run(
      this.darwin === true ? darwinRunningLine(source) : runningLine(source),
      signal,
    )
    if (found.exitCode !== 0 && found.exitCode !== 1) {
      throw new Error(
        `${this.provider}: cannot tell whether ${source} is served: ${said(found.stderr)}`,
      )
    }
    return found.exitCode === 0
  }

  /**
   * Mirage's folder on the machine (`machineDirLine`), where each sshfs keeps
   * its log: resolved once, so every look at a log finds the one sshfs wrote.
   * Mirrors Python's `MachineMounts._folder`.
   *
   * @param prefixes the workspace prefixes the machine has at the same paths.
   * @param signal stops the line.
   */
  private async folder(prefixes: readonly string[], signal?: AbortSignal): Promise<string> {
    const found = await this.run(machineDirLine(prefixes) + 'printf %s "$d"', signal)
    const folder = said(found.stdout)
    if (found.exitCode !== 0 || !folder) throw new Error(`${this.provider}: ${said(found.stderr)}`)
    return folder
  }

  private async serve(
    server: PipeServer,
    prefix: string,
    present: ReadonlyMap<string, [string, string]>,
    folder: string,
    sized: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    this.under.set(prefix, JSON.stringify(present.get(prefix) ?? null))
    const [old, kind] = present.get(prefix) ?? ['', '']
    await this.killCut(prefix, signal)
    if (SERVED_KINDS.has(kind) && this.ours(old, prefix) && !this.sources.has(old))
      await this.reclaim(old, prefix, signal)
    else if (
      SERVED_KINDS.has(kind) &&
      !(await this.tearDown(
        this.unmountLine(prefix, old),
        `unmounting ${prefix} in the machine`,
        signal,
      )) &&
      this.cut.has(old)
    )
      throw new Error(
        `${this.provider}: cannot kill or unmount the ${this.program} left on ${prefix}, so it was not served again`,
      )
    const point = await this.mountpoint(prefix, folder, signal)
    const logPath = `${folder}/${this.program}-${crypto.randomUUID().replaceAll('-', '')}.log`
    const log = singleQuote(logPath)
    this.serves += 1
    const source = `${this.name}-${this.instance}-${String(this.serves)}:${prefix}`
    this.sources.add(source)
    const pipe = await this.openPipe(
      this.transport === 'ssh'
        ? sshfsLine(source, point, logPath, sized)
        : mirageFuseLine(source, point, logPath),
    )
    if (this.transport === 'ssh') this.sized.set(prefix, sized)
    const entry: Served = {
      source,
      pipe,
      server,
      serving: Promise.resolve(),
      ended: false,
      cut: false,
      failure: null,
      ending: null,
    }
    entry.serving = Promise.resolve(
      runDetached(() => SERVED_BY.run(this.machine, () => server.serve(pipe.reader, pipe.writer))),
    ).then(
      () => {
        this.ended(prefix, entry)
      },
      (err: unknown) => {
        entry.failure = err instanceof Error ? err : new Error(String(err))
        this.ended(prefix, entry)
      },
    )
    this.served.set(prefix, entry)
    try {
      const deadline = Date.now() + MOUNT_WAIT_SECONDS * 1000
      for (;;) {
        try {
          const [found, kind] = (await this.table(signal)).get(prefix) ?? ['', '']
          if (!entry.ended && found === source && kind === this.kind) return
        } catch (error) {
          signal?.throwIfAborted()
          const diagnostic = (await pipe.diagnostic?.()) ?? ''
          if (diagnostic) {
            const said = error instanceof Error ? error.message : String(error)
            throw new Error(
              `${this.provider}: ${this.program} did not mount ${prefix}: ${said}; helper said: ${diagnostic}`,
              { cause: error },
            )
          }
          throw error
        }
        if (entry.ended || Date.now() > deadline) {
          const diagnostic = (await pipe.diagnostic?.()) ?? ''
          let reason = diagnostic
          try {
            const written = await this.run(`cat ${log}`, signal)
            const logText = said(written.stdout)
            if (logText) reason = logText + (diagnostic ? `; helper said: ${diagnostic}` : '')
          } catch (error) {
            signal?.throwIfAborted()
            logger.debug?.(
              `${this.provider}: reading the ${this.program} log failed ${String(error)}`,
            )
            if (!reason) reason = `cannot read the ${this.program} log: ${String(error)}`
          }
          reason ||= `no word from ${this.program}`
          if (entry.failure !== null) reason += `; the file server failed: ${entry.failure.message}`
          throw new Error(`${this.provider}: ${this.program} did not mount ${prefix}: ${reason}`)
        }
        signal?.throwIfAborted()
        await sleep(MOUNT_POLL_SECONDS * 1000)
      }
    } finally {
      if (signal?.aborted !== true) await this.dropLog(log)
    }
  }

  /**
   * Kill the sshfs of a prefix whose server ended, unless a line dropped it
   * already or a lost connection ended it: a program blocked on the mount
   * then gets an error rather than hanging. With no work on the machine no
   * program of Mirage's is blocked, and the server most likely ended as the
   * machine paused itself, so the sshfs is left for the next line. The next
   * line unmounts it and serves the prefix again, as for any server that
   * ended; a kill that lands late, even after a restart,
   * reaches only this serve's sshfs, never the one serving the prefix again. A kill the machine does
   * not answer is let go after `UNMOUNT_WAIT_SECONDS`, or when the mounts
   * close.
   */
  private ended(prefix: string, entry: Served): void {
    if (entry.ended) return
    entry.ended = true
    if (this.served.get(prefix) !== entry || !this.working()) return
    const kill = new AbortController()
    const signal = mergeSignals(kill.signal, AbortSignal.timeout(UNMOUNT_WAIT_SECONDS * 1000))
    this.kills.add(kill)
    abortable(this.run(this.killLine(entry.source), signal), signal)
      .then(
        (killed) => {
          if (killed.exitCode !== 0) {
            logger.warn?.(
              `${this.provider}: killing the ${this.program} for ${prefix} failed: ${said(killed.stderr)}`,
            )
          }
        },
        (err: unknown) => {
          if (!kill.signal.aborted) {
            logger.warn?.(
              `${this.provider}: killing the ${this.program} for ${prefix} failed:`,
              err,
            )
          }
        },
      )
      .finally(() => {
        this.kills.delete(kill)
      })
  }

  /**
   * Kill the sshfs an earlier instance of this workspace left serving
   * `prefix`, then unmount it: unmounted alone, it stays blocked on its dead
   * pipe. The next serve may take the same source, so a failed unmount
   * fails loud rather than leaving the old mount to pass for the new one.
   * Each command is let go after `UNMOUNT_WAIT_SECONDS`.
   */
  private async reclaim(source: string, prefix: string, signal?: AbortSignal): Promise<void> {
    await this.run(
      this.killLine(source),
      mergeSignals(signal, AbortSignal.timeout(UNMOUNT_WAIT_SECONDS * 1000)),
    )
    const done = await this.run(
      this.unmountLine(prefix, source),
      mergeSignals(signal, AbortSignal.timeout(UNMOUNT_WAIT_SECONDS * 1000)),
    )
    if (done.exitCode !== 0) {
      throw new Error(
        `${this.provider}: cannot unmount ${prefix}, which this workspace served before a restart: ${said(done.stderr)}`,
      )
    }
  }

  /**
   * Remove the helper's setup log; keeping it only costs a file.
   *
   * @param log the quoted log path in the machine.
   */
  private async dropLog(log: string): Promise<void> {
    try {
      const removed = await this.run(`rm -f -- ${log}`)
      if (removed.exitCode !== 0)
        logger.debug?.(`could not remove sshfs log: ${said(removed.stderr)}`)
    } catch (err) {
      logger.debug?.(`could not remove sshfs log: ${String(err)}`)
    }
  }

  /**
   * Make `prefix` a folder the machine can mount on and answer where its
   * mount shows: `prefix` itself, or on a Mac its real path
   * (`darwinMountpointLine`), a link into Mirage's folder for a prefix in
   * macOS's read-only root. Mirrors Python's `MachineMounts._mountpoint`.
   *
   * @param prefix the prefix to serve.
   * @param folder Mirage's folder on the machine.
   * @param signal stops the line.
   */
  private async mountpoint(prefix: string, folder: string, signal?: AbortSignal): Promise<string> {
    if (this.darwin === true) {
      const root = `${folder}/mnt`
      const made = await this.run(darwinMountpointLine(prefix, root), signal)
      if (made.exitCode === DARWIN_ADMIN_STATUS) {
        throw new Error(darwinAdminHint(this.provider, prefix, root))
      }
      const out = DECODER.decode(made.stdout).replace(/\n$/, '')
      const point = out.slice(out.lastIndexOf('\n') + 1)
      if (made.exitCode !== 0 || !point) {
        throw new Error(
          `${this.provider}: cannot make ${prefix} in the machine: ${said(made.stderr)}`,
        )
      }
      this.points.set(prefix, point)
      return point
    }
    const path = singleQuote(prefix)
    const made = await this.run(
      `mkdir -p ${path} 2>/dev/null || { sudo -n mkdir -p ${path} && ` +
        `sudo -n chown "$(id -u):$(id -g)" ${path}; }`,
      signal,
    )
    if (made.exitCode !== 0) {
      throw new Error(
        `${this.provider}: cannot make ${prefix} in the machine: ${said(made.stderr)}`,
      )
    }
    return prefix
  }

  /**
   * The command that unmounts `prefix` while `source` is on top of it, at
   * its real path on a Mac.
   */
  private unmountLine(prefix: string, source: string): string {
    if (this.darwin === true) return darwinUnmountLine(this.points.get(prefix) ?? prefix, source)
    return unmountLine(prefix, source)
  }

  /** The command that kills what serves `source`. */
  private killLine(source: string): string {
    return this.darwin === true ? darwinKillLine(source) : killLine(source)
  }

  private async table(signal?: AbortSignal): Promise<Map<string, [string, string]>> {
    if (this.darwin === null) {
      const asked = await this.run('uname -s', signal)
      if (asked.exitCode !== 0) {
        throw new Error(
          `${this.provider}: cannot ask the machine its system: ${said(asked.stderr)}`,
        )
      }
      this.darwin = said(asked.stdout) === 'Darwin'
    }
    if (this.darwin) {
      const listed = await this.run(
        darwinTableLine(
          [...this.looked].filter((prefix) => !this.points.has(prefix)).sort(compareCodePoints),
        ),
        signal,
      )
      if (listed.exitCode !== 0) {
        throw new Error(
          `${this.provider}: cannot read the machine's mount table: ${said(listed.stderr)}`,
        )
      }
      const [rows, points] = darwinMountTable(DECODER.decode(listed.stdout), this.points)
      for (const [prefix, point] of points) this.points.set(prefix, point)
      return rows
    }
    const listed = await this.run('cat /proc/mounts', signal)
    if (listed.exitCode !== 0) {
      throw new Error(
        `${this.provider}: cannot read the machine's mount table: ${said(listed.stderr)}`,
      )
    }
    return mountTable(DECODER.decode(listed.stdout))
  }

  /**
   * Unmount `prefix` if the mount on top is still this instance's, then end
   * its server. The sshfs or mirage-fuse of a server a lost connection
   * ended is killed first: it is blocked on a pipe nobody answers, and a
   * lazy unmount alone leaves it so. Each command is let go
   * after `UNMOUNT_WAIT_SECONDS`, warning. A cut server's end began as the
   * connection went, and the line never waits on it. A kill not gone
   * through, or one `signal` stopped, leaves the source cut for the next
   * serve of `prefix` or close; an unmount not gone through is left to
   * close.
   */
  private async drop(
    prefix: string,
    present: ReadonlyMap<string, [string, string]>,
    signal?: AbortSignal,
  ): Promise<void> {
    const entry = this.served.get(prefix)
    if (entry === undefined) return
    this.served.delete(prefix)
    this.under.delete(prefix)
    this.sized.delete(prefix)
    this.changes.delete(prefix)
    const onTop = present.get(prefix)?.[0] === entry.source
    if (onTop) this.detach.set(prefix, entry.source)
    if (entry.cut) await this.killCut(prefix, signal)
    if (
      onTop &&
      (await this.tearDown(
        this.unmountLine(prefix, entry.source),
        `unmounting ${prefix} in the machine`,
      ))
    )
      this.detach.delete(prefix)
    if (!entry.cut) await this.end(prefix, entry)
  }

  /**
   * Kill the sshfs serving `source`, let go after `UNMOUNT_WAIT_SECONDS`,
   * warning when it fails. Mirrors Python's `MachineMounts._kill`.
   *
   * @param prefix the served mountpoint, for the warning.
   * @param source the sshfs's source.
   * @param signal the line's abort signal, which stops the wait.
   * @returns whether the kill went through.
   */
  private async kill(prefix: string, source: string, signal?: AbortSignal): Promise<boolean> {
    const what = `killing the ${this.program} for ${prefix}`
    const deadline = mergeSignals(signal, AbortSignal.timeout(UNMOUNT_WAIT_SECONDS * 1000))
    try {
      const killed = await abortable(this.run(this.killLine(source), deadline), deadline)
      if (killed.exitCode === 0) return true
      logger.warn?.(`${this.provider}: ${what} failed: ${said(killed.stderr)}`)
    } catch (err) {
      signal?.throwIfAborted()
      logger.warn?.(`${this.provider}: ${what} failed:`, err)
    }
    return false
  }

  /**
   * Kill each sshfs or mirage-fuse a lost connection cut that served
   * `prefix`, and forget it once its kill went through; one not gone
   * through is tried again by the next serve of `prefix` or by close.
   * Mirrors Python's `MachineMounts._kill_cut`.
   *
   * @param prefix the served mountpoint.
   * @param signal the line's abort signal, which leaves what is not killed
   *   yet to the next serve or close.
   */
  private async killCut(prefix: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) return
    for (const [source, at] of [...this.cut]) {
      if (at === prefix && (await this.kill(prefix, source, signal))) this.cut.delete(source)
    }
  }

  /**
   * Run one command of a teardown, let go after `UNMOUNT_WAIT_SECONDS`,
   * warning when it fails.
   *
   * @param line the command.
   * @param what what it does, for the warning.
   * @param signal the line's, whose abort propagates.
   * @returns whether it went through.
   */
  private async tearDown(line: string, what: string, signal?: AbortSignal): Promise<boolean> {
    const deadline = mergeSignals(signal, AbortSignal.timeout(UNMOUNT_WAIT_SECONDS * 1000))
    try {
      const done = await abortable(this.run(line, deadline), deadline)
      if (done.exitCode === 0) return true
      logger.warn?.(`${this.provider}: ${what} failed: ${said(done.stderr)}`)
    } catch (err) {
      signal?.throwIfAborted()
      logger.warn?.(`${this.provider}: ${what} failed:`, err)
    }
    return false
  }

  /**
   * Stop `entry`'s pipe and wait for its server to end, once however often
   * asked, let go after `UNMOUNT_WAIT_SECONDS` in all. A failure warns, or
   * only logs once a lost connection cut the pipe (`quiet`).
   *
   * @param prefix the served prefix, for the message.
   * @param entry what serves it.
   * @param quiet whether a lost connection cut the pipe.
   */
  private end(prefix: string, entry: Served, quiet = false): Promise<void> {
    entry.ending ??= (async () => {
      const deadline = AbortSignal.timeout(UNMOUNT_WAIT_SECONDS * 1000)
      try {
        await abortable(entry.pipe.stop(), deadline)
        await abortable(entry.serving, deadline)
        if (entry.failure !== null) throw entry.failure
      } catch (err) {
        const failed = `${this.provider}: ending the file server for ${prefix} failed:`
        if (quiet) logger.debug?.(`${failed} ${String(err)}`)
        else logger.warn?.(failed, err)
      }
    })()
    return entry.ending
  }

  /**
   * Unmount every served prefix and every unmount a drop left undone, and
   * kill each source a lost connection cut. Mirrors Python's
   * `MachineMounts._unmount`.
   *
   * @param signal the line's abort signal: once aborted, the cut sources are
   *   left to the next serve or close.
   */
  private async unmount(signal?: AbortSignal): Promise<void> {
    let present = new Map<string, [string, string]>()
    if (this.served.size > 0 || this.cut.size > 0 || this.detach.size > 0) {
      try {
        const deadline = AbortSignal.timeout(UNMOUNT_WAIT_SECONDS * 1000)
        present = await abortable(this.table(deadline), deadline)
      } catch (err) {
        logger.warn?.(
          `${this.provider}: reading the mount table to unmount failed; unmounting every served prefix:`,
          err,
        )
        present = new Map([
          ...[...this.detach].map(([p, source]): [string, [string, string]] => [
            p,
            [source, this.kind],
          ]),
          ...[...this.served].map(([p, entry]): [string, [string, string]] => [
            p,
            [entry.source, this.kind],
          ]),
        ])
      }
    }
    const pending = [...this.detach].sort(([a], [b]) => compareCodePoints(a, b))
    const detached = new Set(
      [...this.served].filter(([p, entry]) => present.get(p)?.[0] === entry.source).map(([p]) => p),
    )
    for (const prefix of [...this.served.keys()]) await this.drop(prefix, present, signal)
    for (const prefix of [...new Set(this.cut.values())].sort(compareCodePoints))
      await this.killCut(prefix, signal)
    for (const [prefix, source] of pending) {
      if (
        (detached.has(prefix) ||
          present.get(prefix)?.[0] !== source ||
          (await this.tearDown(
            this.unmountLine(prefix, source),
            `unmounting ${prefix} in the machine`,
          ))) &&
        this.detach.get(prefix) === source
      )
        this.detach.delete(prefix)
    }
    this.seen = null
  }
}
