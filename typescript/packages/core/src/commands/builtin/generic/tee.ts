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

import { OutputStream, closeQuietly } from '../../../io/stream.ts'

import { type ClosedPipe, IOResult, type ByteSource } from '../../../io/types.ts'
import { ByteSpool } from '../../../io/spool.ts'
import { pipeReaderOf } from '../../../io/async_line_iterator.ts'
import { chunks } from '../../../io/cooperative.ts'
import { writesTo } from '../../../io/pipe.ts'
import { ByteWriter } from '../../../io/writer.ts'
import { PipeClosed } from '../../../io/errors.ts'
import { LineFacts, type PathSpec, type StatFn } from '../../../types.ts'
import type { CommandFnResult, Context } from '../../config.ts'
import { eisdir, enotdir, fsError, isEnoent, isFsError } from '../../../errors/fs.ts'
import { fsErrorLine } from '../../../errors/render.ts'
import { posixPhrase } from '../../../errors/posix.ts'
import { type FsError } from '../../../errors/types.ts'
import { absentDestError, entryKind } from '../utils/paths.ts'
import { rstripSlash } from '../../../utils/slash.ts'
import { readStdinAsync } from '../utils/stream.ts'
import { specOf } from '../../spec/builtins.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { type FlagValue } from '../../spec/types.ts'
import { SyncModeNotImplementedError } from '../../../machine/sync/errors.ts'
import { decodeText, encodeText } from '../../../shell/bytes.ts'
import { linksOf, mountRoot } from '../utils/links.ts'
import { mountKey } from '../../../utils/key_prefix.ts'
import { SIGPIPE_STATUS } from '../../../shell/constants.ts'
import { getLogger } from '../../../utils/log.ts'

const logger = getLogger('mirage.commands.builtin.generic.tee')

/**
 * How tee answers a write into a pipe whose reader has gone: SIGPIPE without
 * -p and --output-error, nothing under a -nopipe mode, a write error's report
 * under warn and exit. Mirrors Python's PipeErrors.
 */
export enum PipeErrors {
  SIGNAL = 'signal',
  IGNORE = 'ignore',
  REPORT = 'report',
}

export interface TeeFlags {
  append: boolean
  stopOnError: boolean
  pipeErrors: PipeErrors
}

export function parseFlags(bag: Record<string, FlagValue>): TeeFlags {
  // --output-error values are validated declaratively: the spec's
  // choices= makes the parser report any other value and the executor
  // refuse with GNU's invalid-argument lines before tee runs. -p and a bare
  // --output-error are warn-nopipe; the last one typed wins, as GNU's one
  // option does.
  const fl = new FlagView(bag, specOf('tee'))
  let mode: string | null = null
  for (const [, value] of fl.occurrences('p', 'output_error')) {
    mode = typeof value === 'string' ? value : 'warn-nopipe'
  }
  return {
    append: fl.asBool('append'),
    stopOnError: mode === 'exit' || mode === 'exit-nopipe',
    pipeErrors:
      mode === null
        ? PipeErrors.SIGNAL
        : mode.endsWith('-nopipe')
          ? PipeErrors.IGNORE
          : PipeErrors.REPORT,
  }
}

export async function teeGeneric(
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
  stream: (p: PathSpec) => AsyncIterable<Uint8Array>,
  write: (p: PathSpec, data: ByteSource) => Promise<void>,
  append?: (p: PathSpec, data: ByteSource) => Promise<void>,
  stat?: StatFn,
  outputKey?: (path: PathSpec) => string,
): Promise<CommandFnResult> {
  const parsed = parseFlags(ctx.flags)
  const root = mountRoot(ctx)
  if (ctx.stdin != null && !(ctx.stdin instanceof Uint8Array)) {
    const opened: PathSpec[] = []
    const [, io] = await writeOutput(
      paths,
      new Uint8Array(),
      parsed,
      stream,
      write,
      append,
      stat,
      opened,
      root,
    )
    io.closedStdout = closedStdout(parsed)
    if (io.exitCode !== 0 && parsed.stopOnError) {
      await closeQuietly(ctx.stdin)
      return [null, io]
    }
    const source = ctx.stdin
    const parked = { atYield: false }
    return [
      new OutputStream(
        teeStream(
          source,
          opened,
          parsed,
          stream,
          write,
          append,
          io,
          outputKey ?? ((p) => linksOf(ctx)?.resolve(p.virtual) ?? p.virtual),
          parked,
          root,
        )[Symbol.asyncIterator](),
        // Parked at a yield, tee's own return copies what its files still
        // take and closes its input; otherwise nothing would.
        () => (parked.atYield ? Promise.resolve() : closeQuietly(source)),
      ),
      io,
    ]
  }
  const stdinData = await readStdinAsync(ctx.stdin)
  const raw: Uint8Array = stdinData ?? encodeText(texts.join(' '))
  const [stdout, io] =
    paths.length === 0
      ? [raw, new IOResult()]
      : await writeOutput(paths, raw, parsed, stream, write, append, stat, undefined, root)
  io.closedStdout = closedStdout(parsed)
  return [stdout, io]
}

/**
 * How tee answers its stdout's reader going away, as GNU's does under its
 * `PipeErrors` mode. Mirrors Python's _closed_stdout.
 */
function closedStdout(parsed: TeeFlags): ClosedPipe | null {
  if (parsed.pipeErrors === PipeErrors.SIGNAL) return null
  if (parsed.pipeErrors === PipeErrors.IGNORE) return { stderr: new Uint8Array(), exitCode: null }
  return {
    stderr: encodeText(`tee: 'standard output': ${posixPhrase('EPIPE')}\n`),
    exitCode: 1,
  }
}

/**
 * Write one operand. A native append sends only the new bytes, which costs
 * one read on the next access and saves reading and re-uploading the whole
 * object on this one.
 */
async function writeOne(
  path: PathSpec,
  raw: Uint8Array,
  parsed: TeeFlags,
  stream: (p: PathSpec) => AsyncIterable<Uint8Array>,
  write: (p: PathSpec, data: ByteSource) => Promise<void>,
  append: ((p: PathSpec, data: Uint8Array) => Promise<void>) | undefined,
): Promise<void> {
  if (!parsed.append) {
    await write(path, raw)
    return
  }
  if (append !== undefined) {
    await append(path, raw)
    return
  }
  await rewritten(path, stream, write, raw)
}

/**
 * Append with no native append: the file is written back whole, its old
 * bytes then `source`. They are spooled first, so the write that replaces
 * them never reads its own path, and memory holds a chunk of them at a time.
 * Mirrors Python's `_rewritten`.
 */
async function rewritten(
  path: PathSpec,
  stream: (p: PathSpec) => AsyncIterable<Uint8Array>,
  write: (p: PathSpec, data: ByteSource) => Promise<void>,
  source: ByteSource,
): Promise<void> {
  const spool = new ByteSpool()
  try {
    try {
      await spool.fill(stream(path))
    } catch (err) {
      // tee -a creates a missing file: append to empty.
      if (!isEnoent(err)) throw err
      logger.debug?.(`appending to a new file at ${path.virtual}: ${String(err)}`)
    }
    async function* joined(): AsyncIterable<Uint8Array> {
      yield* spool.stream()
      yield* chunks(source)
    }
    await write(path, joined())
  } finally {
    await spool.close()
  }
}

/**
 * Copy `raw` to every operand, GNU-style.
 *
 * An operand that cannot be written is diagnosed and skipped rather than ending
 * the run: GNU keeps going and still writes the rest, and only
 * `--output-error=exit` stops at the first failure. stdin always reaches stdout
 * either way. The operand is named as typed and the strerror comes from the
 * shared table, so an unwritable destination reads like GNU rather than
 * exposing the backend's own exception text.
 *
 * Deliberate divergence: GNU opens every operand up front, so under `exit` an
 * *open* failure aborts before any data is written. A mount has no open/write
 * split — `write` is one call — so the operands before the failure are already
 * written. The two agree whenever the failure is at write time, which is what a
 * remote backend reports.
 */
// GNU's diagnostic for one unwritable operand, a transport error naming it
// below `root`, the mount the command runs on. Mirrors Python's error_line.
function errorLine(path: PathSpec, err: unknown, root = ''): string {
  if (isFsError(err)) return fsErrorLine('tee', path, err)
  const shown = `/${mountKey(path.virtual, root)}`
  return `tee: ${shown}: ${err instanceof Error ? err.message : String(err)}\n`
}

// The error GNU's open of an output would meet, or null. GNU opens the
// outputs in order, so each earlier one is a regular file by now: an output
// under one of them is `Not a directory`. Mirrors Python's open_refusal.
export async function openRefusal(
  stat: StatFn,
  path: PathSpec,
  opened: readonly PathSpec[],
): Promise<FsError | null> {
  if (opened.some((o) => path.virtual.startsWith(`${rstripSlash(o.virtual)}/`))) {
    return enotdir(path)
  }
  const { exists, isDir } = await entryKind(stat, path)
  if (isDir) return eisdir(path)
  if (exists) return null
  const condition = await absentDestError(stat, path)
  if (condition === null) return null
  return fsError(path, condition)
}

export async function writeOutput(
  paths: PathSpec[],
  raw: Uint8Array,
  parsed: TeeFlags,
  stream: (p: PathSpec) => AsyncIterable<Uint8Array>,
  write: (p: PathSpec, data: ByteSource) => Promise<void>,
  append?: (p: PathSpec, data: Uint8Array) => Promise<void>,
  stat?: StatFn,
  openedPaths?: PathSpec[],
  root = '',
): Promise<[ByteSource | null, IOResult]> {
  const errors: string[] = []
  // GNU opens every output before it reads a byte: under exit the first open
  // failure ends the run with nothing written, the outputs before it made
  // empty. A mount write is one call, so the open is probed first. A probe
  // the backend will not answer (a stat its credentials refuse) is no
  // verdict, so that output is opened for real, by writing it nothing, once
  // the outputs before it are opened. Opening an earlier output can fail
  // first, and then it is the one reported.
  if (parsed.stopOnError && stat !== undefined) {
    const opened = new Set<string>()
    for (const [index, path] of paths.entries()) {
      let probed = true
      let refusal: unknown = null
      try {
        refusal = await openRefusal(stat, path, paths.slice(0, index))
      } catch (err) {
        if (err instanceof SyncModeNotImplementedError) throw err
        logger.debug?.(`tee: probing ${path.virtual} failed: ${String(err)}`)
        probed = false
      }
      if (probed && refusal === null) continue
      let failed = path
      for (const prior of paths.slice(0, index)) {
        if (opened.has(prior.virtual)) continue
        try {
          if (!(parsed.append && (await entryKind(stat, prior)).exists)) {
            await write(prior, new Uint8Array(0))
          }
        } catch (err) {
          failed = prior
          refusal = err
          break
        }
        opened.add(prior.virtual)
      }
      if (refusal === null) {
        try {
          await writeOne(path, new Uint8Array(0), parsed, stream, write, append)
          opened.add(path.virtual)
          continue
        } catch (err) {
          refusal = err
        }
      }
      const stderr = encodeText(errorLine(failed, refusal, root))
      return [null, new IOResult({ exitCode: 1, stderr })]
    }
  }
  for (const [index, path] of paths.entries()) {
    // A store keeps a key over a directory or under a file, where an open
    // would fail, so the open is probed for every output, not only the ones
    // --output-error=exit probed above. A missing parent is the write's to
    // refuse, which a keyed store makes as a redirect does.
    let refusal: FsError | null = null
    // Under exit every output was proved or opened above.
    let proved = stat !== undefined && parsed.stopOnError
    if (stat !== undefined && !parsed.stopOnError) {
      try {
        refusal = await openRefusal(stat, path, paths.slice(0, index))
        proved = refusal === null
      } catch (err) {
        if (err instanceof SyncModeNotImplementedError) throw err
        logger.debug?.(`tee: probing ${path.virtual} failed: ${String(err)}`)
      }
    }
    if (refusal !== null && refusal.code !== 'ENOENT') {
      errors.push(errorLine(path, refusal, root))
      continue
    }
    if (openedPaths !== undefined && proved) {
      // A streamed output's own write creates it; writing it nothing first
      // would cost the store a write (a PUT, a revision).
      openedPaths.push(path)
      continue
    }
    try {
      await writeOne(path, raw, parsed, stream, write, append)
      openedPaths?.push(path)
    } catch (err) {
      if (err instanceof PipeClosed) {
        // A pipe operand whose reader has gone: SIGPIPE ends tee with what it
        // reported, unless -p or --output-error say otherwise.
        if (parsed.pipeErrors === PipeErrors.SIGNAL) {
          const stderr = errors.length > 0 ? encodeText(errors.join('')) : null
          return [null, new IOResult({ exitCode: SIGPIPE_STATUS, stderr })]
        }
        if (parsed.pipeErrors === PipeErrors.IGNORE) continue
        errors.push(errorLine(path, fsError(path, 'EPIPE'), root))
      } else errors.push(errorLine(path, err, root))
      if (parsed.stopOnError) break
    }
  }
  if (errors.length > 0) {
    return [raw, new IOResult({ exitCode: 1, stderr: encodeText(errors.join('')) })]
  }
  return [raw, new IOResult()]
}

async function consumeOutput(
  path: PathSpec,
  parsed: TeeFlags,
  stream: (p: PathSpec) => AsyncIterable<Uint8Array>,
  write: (p: PathSpec, data: ByteSource) => Promise<void>,
  append: ((p: PathSpec, data: ByteSource) => Promise<void>) | undefined,
  source: ByteSource,
): Promise<void> {
  if (!parsed.append) await write(path, source)
  else if (append !== undefined) await append(path, source)
  else await rewritten(path, stream, write, source)
}

async function* teeStream(
  source: ByteSource,
  paths: PathSpec[],
  parsed: TeeFlags,
  stream: (p: PathSpec) => AsyncIterable<Uint8Array>,
  write: (p: PathSpec, data: ByteSource) => Promise<void>,
  append: ((p: PathSpec, data: ByteSource) => Promise<void>) | undefined,
  io: IOResult,
  outputKey: (path: PathSpec) => string,
  parked: { atYield: boolean },
  root: string,
): AsyncIterable<Uint8Array> {
  const writers = new Map<string, { path: PathSpec; writer: ByteWriter; copies: number }>()
  const errors = [decodeText(await io.materializeStderr())]
  const failed = (path: PathSpec, error: unknown): boolean => {
    if (error instanceof PipeClosed) {
      if (parsed.pipeErrors === PipeErrors.SIGNAL) {
        io.exitCode = SIGPIPE_STATUS
        return true
      }
      if (parsed.pipeErrors === PipeErrors.IGNORE) return false
      error = fsError(path, 'EPIPE')
    }
    errors.push(errorLine(path, error, root))
    io.exitCode = 1
    return parsed.stopOnError
  }
  for (const path of paths) {
    const key = outputKey(path)
    const prior = writers.get(key)
    if (prior !== undefined) {
      if (parsed.append) prior.copies++
    } else
      writers.set(key, {
        path,
        copies: 1,
        writer: new ByteWriter((input) =>
          consumeOutput(path, parsed, stream, write, append, input),
        ),
      })
  }
  const feed = async (chunk: Uint8Array): Promise<boolean> => {
    for (const [key, { path, writer, copies }] of writers) {
      try {
        for (let n = 0; n < copies; n++) await writer.write(chunk)
      } catch (error) {
        await writer.abort()
        writers.delete(key)
        if (failed(path, error)) return false
      }
    }
    return true
  }
  const piped = pipeReaderOf(source)
  const goesOn =
    parsed.pipeErrors !== PipeErrors.SIGNAL &&
    !(parsed.pipeErrors === PipeErrors.REPORT && parsed.stopOnError)
  const input = chunks(source)[Symbol.asyncIterator]()
  if (piped !== null) piped.readsOn = goesOn
  // A tee that goes on once nobody reads its stdout reads for its files alone.
  const taken = (): Promise<IteratorResult<Uint8Array>> =>
    goesOn ? writesTo(null, () => input.next()) : input.next()
  let interrupted = false
  let closed = true
  try {
    // GNU's tee opens every output before it reads: a refused one is
    // reported (or ends it under exit) while the input is quiet.
    for (const [key, { path, writer }] of writers) {
      try {
        await writer.opened()
      } catch (error) {
        await writer.abort()
        writers.delete(key)
        if (failed(path, error)) {
          closed = false
          await closeQuietly(source)
          return
        }
      }
    }
    for (;;) {
      const next = await taken()
      // tee writes to stdout before its files, so what that refuses reaches
      // them only when it goes on without it.
      const refused = piped?.readerEnds() === true
      if (next.done === true || ((goesOn || !refused) && !(await feed(next.value)))) {
        closed = false
        return
      }
      parked.atYield = true
      yield next.value
      parked.atYield = false
    }
  } catch (error) {
    closed = false
    interrupted = true
    throw error
  } finally {
    // stdout's reader left: GNU's tee goes on copying its input to the
    // files unless that ends it (SIGPIPE, or exit).
    if (closed && goesOn) {
      try {
        while (writers.size > 0) {
          const next = await taken()
          if (next.done === true || !(await feed(next.value))) break
        }
      } catch (error) {
        logger.debug?.(`tee: input failed after its reader left: ${String(error)}`)
        interrupted = true
      }
    }
    await input.return?.()
    for (const { path, writer } of writers.values()) {
      try {
        if (interrupted) await writer.abort()
        else await writer.finish()
      } catch (error) {
        failed(path, error)
      }
    }
    const stderr = errors.join('')
    io.stderr = stderr.length > 0 ? encodeText(stderr) : null
  }
}

/** A tee line writes the files it names. Mirrors Python's `facts`. */
export function facts(fl: FlagView, operands: readonly (string | PathSpec)[]): LineFacts {
  return new LineFacts({ writes: operands.length > 0 })
}
