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

import type { CommandFn } from '../../../config.ts'
import type { PathSpec } from '../../../../types.ts'
import type { GenericCommand } from '../adapter.ts'
import {
  type CommandFiles,
  commandFiles,
  dirAwareStat,
  dirAwareStream,
  fileSize,
  resolveOrEmpty,
} from '../files.ts'
import { specOf } from '../../../spec/builtins.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { IOResult, materialize, type ByteSource } from '../../../../io/types.ts'
import { ByteSpool } from '../../../../io/spool.ts'
import { StreamRefusal } from '../../../../rs/errors.ts'
import {
  closeStream,
  openStream,
  serveRequests,
  type OpenStream,
  type RequestHost,
  type Served,
} from '../../../../rs/stream.ts'
import { byteView, encodeText, utf8Locale } from '../../../../shell/bytes.ts'
import { concat } from '../../../../utils/bytes.ts'
import { getLogger } from '../../../../utils/log.ts'
import { windowSizes } from '../../../../utils/ranges.ts'
import { fsError, isFsError } from '../../../../errors/fs.ts'
import { isStdin, rangedStream, resolveSource, stdinStat, stdinStream } from '../../utils/stream.ts'
import {
  errorsFirst,
  operandsIo,
  reportFsError,
  reportedStream,
  splitReadable,
} from '../../utils/operands.ts'

const logger = getLogger('mirage.commands.builtin.generic_bind.builders.tac')

/** The last window a ranged operand is read in (`windowSizes`), as an object
 * store's reads grow. */
const LAST_WINDOW = 8 * 1024 * 1024

/** A ranged operand's read failed; the operand ends there. Mirrors Python's
 * _Unread. */
export class Unread extends Error {
  constructor(readonly error: unknown) {
    super(String(error))
  }
}

/** A whole input the engine reads and emits one range at a time. */
class Spooled implements RequestHost {
  readonly spool = new ByteSpool()

  constructor(readonly errors: ByteSpool) {}

  async serve(request: Readonly<Record<string, unknown>>): Promise<Served> {
    const [offset, size] = [Number(request.offset), Number(request.size)]
    if (request.op === 'emit') return { reply: {}, output: this.spool.stream(offset, size) }
    return { reply: {}, data: await this.spool.read(offset, size) }
  }
}

/** A file read where the engine asks, from its end back, as GNU's tac reads
 * a regular file: each read is answered from a window of the file that ends
 * where the read does, read in one request, of the sizes `windowSizes` gives
 * up to LAST_WINDOW, so a reader that takes the last records costs about
 * their bytes, and a whole reversal a few reads. Mirrors Python's _Ranged. */
export class Ranged implements RequestHost {
  private start: number
  private held: Uint8Array = new Uint8Array()
  private readonly widths = windowSizes(LAST_WINDOW)

  constructor(
    private readonly read: CommandFiles['read'],
    readonly path: PathSpec,
    size: number,
    readonly errors: ByteSpool,
  ) {
    this.start = size
  }

  private holds(offset: number, end: number): boolean {
    return this.start <= offset && end <= this.start + this.held.byteLength
  }

  async serve(request: Readonly<Record<string, unknown>>): Promise<Served> {
    const [offset, size] = [Number(request.offset), Number(request.size)]
    const end = offset + size
    if (request.op === 'emit') {
      if (this.holds(offset, end)) {
        return { reply: {}, output: this.held.slice(offset - this.start, end - this.start) }
      }
      return { reply: {}, output: this.emitted(offset, end) }
    }
    if (size > 0 && !this.holds(offset, end)) {
      const first = Math.max(0, end - Math.max(size, this.widths.next().value))
      let held: Uint8Array
      try {
        held = await materialize(this.read(this.path, first, end - first))
      } catch (err) {
        if (!isFsError(err)) throw err
        throw new Unread(err)
      }
      // The file is shorter than its stat said: it changed.
      if (held.byteLength !== end - first) throw new Unread(fsError(this.path, 'EIO'))
      this.start = first
      this.held = held
    }
    return { reply: {}, data: this.held.slice(offset - this.start, end - this.start) }
  }

  private async *emitted(offset: number, end: number): AsyncGenerator<Uint8Array> {
    let sent = 0
    try {
      for await (const chunk of rangedStream(this.read, this.path, offset, end)) {
        sent += chunk.byteLength
        yield chunk
      }
    } catch (err) {
      if (!isFsError(err)) throw err
      throw new Unread(err)
    }
    // The file is shorter than its stat said: it changed.
    if (sent !== end - offset) throw new Unread(fsError(this.path, 'EIO'))
  }
}

/** Each input reversed in turn: a file of known length read where the
 * engine asks (Ranged), any other held whole first; a ranged read that fails
 * ends its file, reported as a read that fails is, and the next input goes
 * on; running out of memory ends the run, exit 1. Mirrors Python's
 * _reversed. */
async function* reversed(
  engine: OpenStream,
  inputs: readonly (ByteSource | [PathSpec, number])[],
  io: IOResult,
  read: CommandFiles['read'],
  signal?: AbortSignal,
): AsyncIterable<Uint8Array> {
  const errors = new ByteSpool()
  try {
    for (const given of inputs) {
      if (Array.isArray(given)) {
        const [path, size] = given
        engine.begin({ size })
        try {
          yield* serveRequests(engine, new Ranged(read, path, size, errors), signal)
        } catch (err) {
          if (!(err instanceof Unread)) throw err
          await reportFsError(io, 'tac', path, err.error)
        }
      } else {
        const spooled = new Spooled(errors)
        try {
          await spooled.spool.fill(given)
          engine.begin({ size: spooled.spool.size })
          yield* serveRequests(engine, spooled, signal)
        } finally {
          await spooled.spool.close()
        }
      }
      if (engine.status() !== 0) break
    }
  } finally {
    if (engine.status() !== 0) {
      io.exitCode = 1
      io.stderr = concat([await materialize(io.stderr), await materialize(await errors.output())])
    }
    await errors.close()
    await closeStream(engine)
  }
}

const tac: CommandFn = async (_client, paths, _texts, ctx) => {
  const fl = new FlagView(ctx.flags, specOf('tac'))
  const separator = fl.asStr('separator')
  let engine: OpenStream
  try {
    engine = await openStream('tac', {
      separator: separator === undefined ? null : byteView(separator),
      before: fl.asBool('before'),
      regex: fl.asBool('regex'),
      utf8: utf8Locale(ctx.env),
    })
  } catch (err) {
    if (!(err instanceof StreamRefusal)) throw err
    return [null, new IOResult({ exitCode: 1, stderr: encodeText(`${err.message}\n`) })]
  }
  // The separator is refused before any operand is touched; the engine is
  // closed if resolving them fails before the output takes it over.
  const files = commandFiles(ctx, paths)
  let resolved: PathSpec[]
  try {
    resolved = await resolveOrEmpty(files, paths)
  } catch (err) {
    await closeStream(engine)
    throw err
  }
  const ranged = files.answers('read_range')
  if (!ranged) files.readOperands(resolved, { stops: true })
  let readable: PathSpec[]
  let err: string
  try {
    ;[readable, err] = await splitReadable(resolved, stdinStat(dirAwareStat(files, ctx)), 'tac')
  } catch (error) {
    await closeStream(engine)
    throw error
  }
  if (err !== '' && readable.length === 0) {
    await closeStream(engine)
    return [null, operandsIo(err)]
  }
  const stream = stdinStream(dirAwareStream(files, ctx), ctx.stdin)
  const io = new IOResult()
  const sizeOf = fileSize(files, ctx, true)
  const inputs: (ByteSource | [PathSpec, number])[] = []
  try {
    for (const path of readable) {
      let size: number | null
      try {
        size = await rangedSize(path, sizeOf, ranged)
      } catch (error) {
        if (!isFsError(error)) throw error
        // The operand went since it was checked: read whole, its read fails
        // in its turn, as one that fails does.
        logger.debug?.(`tac: ${path.virtual} went before it was measured`, error)
        size = null
      }
      inputs.push(size !== null ? [path, size] : reportedStream(stream(path), io, path, 'tac'))
    }
  } catch (error) {
    await closeStream(engine)
    throw error
  }
  if (inputs.length === 0) inputs.push(resolveSource(ctx.stdin))
  return errorsFirst([reversed(engine, inputs, io, files.read, ctx.signal), io], err)
}

/** A file operand's length where it can be read where tac asks, null for
 * one read whole first: standard input, a backend that reads no byte
 * ranges, and what `fileSize` gives no size for (a device or a pipe, a file
 * of no known length, a version the line pins, one the read cache holds, an
 * empty file a store with permission bits may still refuse, a length that
 * moved since the listing). Mirrors Python's _ranged_size. */
async function rangedSize(
  path: PathSpec,
  sizeOf: (p: PathSpec) => Promise<number | null>,
  ranged: boolean,
): Promise<number | null> {
  if (!ranged || isStdin(path)) return null
  return sizeOf(path)
}

export const BUILDER: GenericCommand = {
  name: 'tac',
  read: true,
  fn: tac,
}
