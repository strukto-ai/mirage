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

import type { util } from 'zod'
import { specOf } from '../../spec/builtins.ts'
import { FlagView } from '../../spec/flag_view.ts'
import type { FlagValue } from '../../spec/types.ts'
import { matchWord } from '../../spec/word_choice.ts'
import { atOffsets, eachOperand, guarded, operandStat } from '../utils/operands.ts'
import { MemoryExhausted } from '../../../io/errors.ts'
import { memoryRoom } from '../../../io/memory.ts'
import { IOResult, type CommandOutput } from '../../../io/types.ts'
import { StreamRefusal } from '../../../rs/errors.ts'
import { openStream, openStreamSync, type OpenStream } from '../../../rs/stream.ts'
import {
  CapacityState,
  DEVICE_NUMBERS_KEY,
  FileType,
  Follow,
  LINK_TARGET_KEY,
  LineFacts,
  type CapacityResult,
  type FileStat,
  type PathSpec,
} from '../../../types.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import { isoTimestamp } from '../../../utils/dates.ts'
import { fsErrorLine } from '../../../errors/render.ts'
import { enoent, fsStrerror, isFsError } from '../../../errors/fs.ts'
import { concat } from '../../../utils/bytes.ts'
import { shellQuoteAlways } from '../../../utils/quote.ts'
import {
  blockCount,
  contentSize,
  isCharDevice,
  linkCount,
  posixMode,
  sizeUnknown,
} from '../../../utils/stat_view.ts'
import type { Context } from '../../config.ts'
import { idText, lsModeString, nanosecondsOf } from '../utils/formatting.ts'
import {
  UNKNOWN_ID_NAME,
  groupId,
  groupName,
  identityOf,
  ownerId,
  ownerName,
  type Identity,
} from '../utils/identity.ts'
import { missingOperandError, wordRefusalError } from '../../spec/usage.ts'
import { byteView, encodeText, fromByteView } from '../../../shell/bytes.ts'
import { linksOf, mountsOf, dispatchOf, stdinLink } from '../utils/links.ts'
import { vfsStatPath } from '../utils/paths.ts'
import { isStdin, stdinFstat } from '../utils/stream.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

// GNU's terse layouts (-t), in their directives.
const TERSE = '%n %s %b %f %u %g %D %i %h %t %T %X %Y %Z %W %o'
const TERSE_FS = '%n %i %l %t %s %S %b %f %a %c %d'

// GNU's file-system report (coreutils 9.7 stat -f), in its directives.
const FS_LAYOUT = [
  '  File: "%n"',
  '    ID: %-8i Namelen: %-7l Type: %T',
  'Block size: %-10s Fundamental block size: %S',
  'Blocks: Total: %-10b Free: %-10f Available: %a',
  'Inodes: Total: %-10c Free: %d',
].join('\n')

const FS_STDIN = "using '-' to denote standard input does not work in file system mode"

type StatfsFn = (p: PathSpec) => Promise<[string, CapacityResult]>

// What -f reports outside a workspace: nothing is known about the file
// system that holds a path.
const NO_FILE_SYSTEM: [string, CapacityResult] = ['-', { state: CapacityState.UNKNOWN }]

const EXHAUSTED = new MemoryExhausted().message
const BATCH_CHARS = 16384

interface FormatNeeds {
  readonly warnings: boolean
  readonly times: boolean
  readonly mode: boolean
  readonly identity: boolean
  readonly device: boolean
  readonly link: boolean
}

function statStamp(value: string | null): [number, number] | null {
  const seconds = isoTimestamp(value)
  if (seconds === null) return null
  return [Math.floor(seconds), nanosecondsOf(value)]
}

function fileKind(s: FileStat): string {
  if (s.type === FileType.DIRECTORY) return 'directory'
  if (s.type === FileType.SYMLINK) return 'symlink'
  if (isCharDevice(s)) return 'char_device'
  if (s.type === FileType.FIFO) return 'fifo'
  return 'file'
}

function fileRecord(
  s: FileStat,
  name: string,
  identity: Identity | null,
  needs: FormatNeeds,
): Record<string, util.JSONType> {
  const record: Record<string, util.JSONType> = {
    name: byteView(name),
    kind: fileKind(s),
    size: sizeUnknown(s) ? null : contentSize(s),
    blocks: blockCount(s),
    nlink: linkCount(s),
  }
  if (needs.link && s.type === FileType.SYMLINK) {
    const target = s.extra[LINK_TARGET_KEY]
    if (typeof target === 'string' && target !== '') record.link_target = byteView(target)
  }
  if (needs.mode) {
    record.posix_mode = posixMode(s)
    record.mode_str = lsModeString(s)
  }
  if (needs.identity) {
    record.uid = byteView(idText(ownerId(s.uid, identity)))
    record.owner = byteView(ownerName(s.uid, identity) ?? UNKNOWN_ID_NAME)
    record.gid = byteView(idText(groupId(s.gid, identity)))
    record.group = byteView(groupName(s.gid, identity) ?? UNKNOWN_ID_NAME)
  }
  if (needs.times) {
    record.atime = statStamp(s.atime ?? s.modified)
    record.mtime = statStamp(s.modified)
    record.ctime = statStamp(s.ctime)
    record.birthtime = statStamp(s.birthtime)
  }
  if (needs.device) {
    record.dev = s.dev
    const device = s.extra[DEVICE_NUMBERS_KEY]
    if (
      Array.isArray(device) &&
      device.length === 2 &&
      typeof device[0] === 'number' &&
      typeof device[1] === 'number'
    ) {
      record.rdev = [device[0], device[1]]
    }
  }
  return record
}

function countText(value: number | null | undefined): string | null {
  return value == null || !Number.isFinite(value) ? null : BigInt(Math.trunc(value)).toString()
}

function fsRecord(name: string, kind: string, cap: CapacityResult): Record<string, util.JSONType> {
  const quota = cap.state === CapacityState.QUOTA
  const record: Record<string, util.JSONType> = {
    name: byteView(name),
    kind: byteView(kind),
    quota,
  }
  if (quota) {
    record.total = countText(cap.total)
    record.used = countText(cap.used)
    record.available = countText(cap.available)
    record.inodes = countText(cap.inodes)
    record.inodes_used = countText(cap.inodesUsed)
  }
  return record
}

class StatBatch {
  private stream: OpenStream | null = null
  private needs: FormatNeeds | null = null
  private readonly pending: string[] = []
  private pendingChars = 0
  private readonly chunks: Uint8Array[] = []
  private readonly notes: [number, Uint8Array][] = []
  private offset = 0
  private emitted = 0
  private failed = false

  constructor(
    private readonly fmt: string | null,
    private readonly printf: boolean,
    private readonly fileSystem: boolean,
  ) {}

  async ensureOpen(): Promise<FormatNeeds> {
    if (this.needs === null) {
      const before = memoryRoom()
      const config = {
        format: this.fmt === null ? null : byteView(this.fmt),
        printf: this.printf,
        file_system: this.fileSystem,
        memory_room: before,
      }
      this.stream = await openStream('stat', config)
      const after = memoryRoom()
      if (after !== before) {
        this.stream.close()
        this.stream = openStreamSync('stat', { ...config, memory_room: after })
      }
      const meta = JSON.parse(DEC.decode(this.stream.metadata())) as { needs: FormatNeeds }
      this.needs = meta.needs
    }
    return this.needs
  }

  flush(): void {
    if (this.pending.length === 0) return
    if (this.stream === null || this.needs === null) {
      throw new Error('stat batch flushed before stream opened')
    }
    const payload = ENC.encode(this.pending.join(''))
    this.pending.length = 0
    this.pendingChars = 0
    let rendered: Uint8Array
    try {
      rendered = this.stream.feed(payload)
    } catch (err) {
      if (err instanceof StreamRefusal && err.message === EXHAUSTED) throw new MemoryExhausted()
      throw err
    }
    if (this.needs.warnings) {
      const meta = JSON.parse(DEC.decode(this.stream.metadata())) as {
        warnings: [number, string][]
      }
      for (const [localAt, msg] of meta.warnings) {
        this.notes.push([this.offset + localAt, fromByteView(msg)])
      }
    }
    this.chunks.push(rendered)
    this.offset += rendered.byteLength
  }

  add(record: Readonly<Record<string, util.JSONType>>): void {
    const line = JSON.stringify(record) + '\n'
    if (this.pending.length > 0 && this.pendingChars + line.length > BATCH_CHARS) {
      this.flush()
    }
    this.pending.push(line)
    this.pendingChars += line.length
    this.emitted += 1
    if (this.pendingChars >= BATCH_CHARS) this.flush()
  }

  fail(line: Uint8Array): void {
    this.flush()
    this.notes.push([this.offset, line])
    this.failed = true
  }

  finish(): CommandOutput {
    this.flush()
    return noted(this.chunks, this.emitted, this.notes, this.failed)
  }

  close(): void {
    this.stream?.close()
    this.stream = null
  }
}

// The reports as output, each stderr line at its exact byte offset. Mirrors
// Python's _noted.
function noted(
  chunks: readonly Uint8Array[],
  emitted: number,
  notes: readonly (readonly [number, Uint8Array])[],
  failed: boolean,
): CommandOutput {
  const io = new IOResult({ exitCode: failed ? 1 : 0 })
  if (emitted === 0) {
    if (notes.length > 0) io.stderr = concat(notes.map(([, line]) => line))
    return [null, io]
  }
  return [atOffsets(concat(chunks), notes, io), io]
}

// Report the file system each operand is on, GNU `stat -f`. The operand stat
// settles that a path exists first, so a missing one fails in the words a
// plain stat would find for it; `statfs` is null outside a workspace.
async function fileSystems(
  paths: PathSpec[],
  fmt: string,
  probe: (p: PathSpec, stop: AbortSignal) => Promise<FileStat>,
  statfs: StatfsFn | null,
  printf = false,
): Promise<CommandOutput> {
  const found = async (
    p: PathSpec,
    stop: AbortSignal,
  ): Promise<{ system: [string, CapacityResult] } | { error: unknown } | null> => {
    if (p.rawPath === '-') return null
    try {
      await probe(p, stop)
      stop.throwIfAborted()
      return { system: statfs !== null ? await statfs(p) : NO_FILE_SYSTEM }
    } catch (e) {
      if (!isFsError(e)) throw e
      return { error: e }
    }
  }
  // The operands are asked about together, OPERAND_CONCURRENCY at once, and
  // reported in operand order.
  const answers = await eachOperand(paths, async (p, stop) => [p, await found(p, stop)] as const)
  const batch = new StatBatch(fmt, printf, true)
  let opened = false
  try {
    for (const [p, answer] of answers) {
      if (answer === null) {
        batch.fail(encodeText(`stat: ${FS_STDIN}\n`))
        continue
      }
      if ('error' in answer) {
        const strerror = fsStrerror(answer.error)
        batch.fail(
          encodeText(
            `stat: cannot read file system information for ${shellQuoteAlways(p.rawPath)}` +
              `${strerror !== null ? `: ${strerror}` : ''}\n`,
          ),
        )
        continue
      }
      if (!opened) {
        await batch.ensureOpen()
        opened = true
      }
      const [kind, cap] = answer.system
      batch.add(fsRecord(p.rawPath, kind, cap))
    }
    return batch.finish()
  } finally {
    batch.close()
  }
}

// statfs through the dispatcher.
async function dispatchedStatfs(
  dispatch: DispatchFn,
  path: PathSpec,
): Promise<[string, CapacityResult]> {
  const [result] = (await dispatch('statfs', path)) as [[string, CapacityResult], unknown]
  return result
}

interface StatFlags {
  readonly format: string | null
  readonly fileSystem: boolean
  readonly deref: boolean
  readonly printf: boolean
  readonly terse: boolean
}

function parseFlags(bag: Record<string, FlagValue>): StatFlags {
  const fl = new FlagView(bag, specOf('stat'))
  // The later of -c and --printf sets the format, and either one overrides -t.
  const last = fl.typedOrder('format', 'printf').at(-1)
  return {
    format: last === undefined ? null : (fl.asStr(last) ?? null),
    fileSystem: fl.asBool('file_system'),
    deref: fl.asBool('dereference'),
    printf: last === 'printf',
    terse: fl.asBool('terse'),
  }
}

const CACHED_WORDS = ['default', 'never', 'always']

/**
 * Run stat over resolved operands, GNU semantics. Several operands ask
 * `readMany` for their stats together (`firstLines: 0`) before each is
 * stat'ed. Mirrors Python's `stat_generic`.
 */
export async function statGeneric(
  paths: PathSpec[],
  ctx: Context,
  stat: (p: PathSpec) => Promise<FileStat>,
  readMany?: (paths: readonly PathSpec[], options?: { firstLines?: number }) => Promise<void>,
): Promise<CommandOutput> {
  const cached = new FlagView(ctx.flags, specOf('stat')).asStr('cached')
  if (cached !== undefined) {
    const match = matchWord(cached, CACHED_WORDS)
    if (!match.matched)
      throw wordRefusalError('stat', '--cached', cached, CACHED_WORDS, undefined, match.kind)
  }
  const parsed = parseFlags(ctx.flags)
  if (paths.length === 0) throw missingOperandError('stat', null)
  if (!parsed.fileSystem && paths.length > 1) await readMany?.(paths, { firstLines: 0 })
  const fmt = parsed.format ?? (parsed.terse ? (parsed.fileSystem ? TERSE_FS : TERSE) : null)
  const statPath = vfsStatPath(ctx.vfs)
  if (parsed.fileSystem) {
    const dispatch = dispatchOf(ctx)
    // Once another operand has failed, this one asks for nothing more, its
    // namespace stat included.
    const probe = (p: PathSpec, stop: AbortSignal): Promise<FileStat> =>
      operandStat(
        p,
        guarded(stop, stat),
        statPath === undefined ? undefined : guarded(stop, statPath),
        mountsOf(ctx),
        linksOf(ctx),
      )
    const statfs: StatfsFn | null =
      dispatch !== undefined ? (p) => dispatchedStatfs(dispatch, p) : null
    return fileSystems(paths, fmt ?? FS_LAYOUT, probe, statfs, parsed.printf)
  }
  const links = parsed.deref ? null : (linksOf(ctx) ?? null)
  const identity = identityOf(ctx)
  const found = async (
    p: PathSpec,
    stop: AbortSignal,
  ): Promise<{ stat: FileStat } | { error: unknown }> => {
    try {
      // An operand `-` reports what standard input is attached to, as fstat
      // answers it, and so does `/dev/stdin` (or `/dev/fd/0`) under -L,
      // which follows the link to it.
      if (p.rawPath === '-' || (parsed.deref && isStdin(p, false))) {
        return { stat: await stdinFstat(ctx.stdin ?? null) }
      }
      // GNU stat lstats: a symlink operand reports the link itself, not
      // its target, unless -L asks to dereference. A link has no backend
      // inode, so the namespace is the only authority for it.
      const linked = parsed.deref
        ? null
        : (stdinLink(p, ctx.stdin ?? null) ?? links?.statAt(p.virtual) ?? null)
      if (linked !== null) return { stat: linked }
      return {
        // Once another operand has failed, this one asks for nothing more,
        // its namespace stat included.
        stat: await operandStat(
          p,
          guarded(stop, stat),
          statPath === undefined ? undefined : guarded(stop, statPath),
          mountsOf(ctx),
          linksOf(ctx),
          parsed.deref,
        ),
      }
    } catch (e) {
      if (!isFsError(e)) throw e
      return { error: e }
    }
  }
  // The operands are stat'ed together, OPERAND_CONCURRENCY at once, and
  // reported in operand order.
  const stats = await eachOperand(paths, async (p, stop) => [p, await found(p, stop)] as const)
  const batch = new StatBatch(fmt, parsed.printf, false)
  let needs: FormatNeeds | null = null
  try {
    for (const [p, s] of stats) {
      if ('error' in s) {
        // GNU stat keeps reporting the remaining operands, exit 1.
        const line =
          p.rawPath === '-'
            ? `stat: cannot stat standard input: ${String(fsStrerror(s.error))}\n`
            : parsed.deref && isStdin(p, false)
              ? fsErrorLine('stat', p, enoent(p))
              : fsErrorLine('stat', p, s.error)
        batch.fail(encodeText(line))
        continue
      }
      needs ??= await batch.ensureOpen()
      batch.add(fileRecord(s.stat, p.rawPath, identity, needs))
    }
    return batch.finish()
  } finally {
    batch.close()
  }
}

/** A stat line reports a link itself unless `-L`. Mirrors Python's `facts`. */
export function facts(fl: FlagView, _operands: readonly (string | PathSpec)[]): LineFacts {
  return new LineFacts({ follows: fl.asBool('dereference') ? Follow.LAST : Follow.NONE })
}
