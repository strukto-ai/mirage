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

import type { BackendClient } from '../../../../core/api/base.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import { isEisdir, isFsError, isReadFailure } from '../../../../errors/fs.ts'
import { chunks } from '../../../../io/cooperative.ts'
import { OutputStream, closeQuietly } from '../../../../io/stream.ts'
import { type ByteSource, IOResult } from '../../../../io/types.ts'
import { YieldBudget } from '../../../../io/yield_budget.ts'
import { openStream, type OpenStream } from '../../../../rs/stream.ts'
import { FileType, type PathSpec } from '../../../../types.ts'
import { concat } from '../../../../stdlib/bytes.ts'
import { command } from '../../../registry.ts'
import { commandFiles } from '../../generic_bind/files.ts'
import { specOf } from '../../../spec/builtins.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import type { CommandFnResult, Context } from '../../../types.ts'

/**
 * The diagnostics so far. Each read starts its own pass over them, so
 * concurrent readers each read all of them.
 */
class Diagnostics implements AsyncIterable<Uint8Array> {
  constructor(
    private readonly parts: readonly Uint8Array[],
    private readonly count: number,
  ) {}

  async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
    await Promise.resolve()
    yield* this.parts.slice(0, this.count)
  }
}

/** Collect diagnostics before yielding output and drain pending work. */
export async function* drained(
  stream: OpenStream,
  output: Uint8Array,
  io: IOResult,
  budget: YieldBudget,
  errors: Uint8Array[],
): AsyncGenerator<Uint8Array> {
  for (;;) {
    io.exitCode = stream.status()
    const notice = stream.takeStderr()
    if (notice.byteLength > 0) {
      errors.push(notice)
      io.stderr = new Diagnostics(errors, errors.length)
    }
    if (output.byteLength > 0) yield output
    if (!stream.busy()) return
    await budget.run()
    output = stream.drain()
  }
}

/**
 * What bc says of an input it opened but cannot read: its scanner's read
 * failed. `name` is the input as bc names it, `(standard_in)` for standard
 * input. Mirrors Python's `_unreadable`.
 */
function unreadable(name: string): string {
  return `${name} 1: read() in flex scanner failed\n`
}

/**
 * One operand bc runs ahead of standard input, or what it says when it
 * cannot read it.
 */
export async function readFile(path: PathSpec, ctx: Context): Promise<[Uint8Array, string | null]> {
  const failed = unreadable(path.rawPath)
  try {
    if (ctx.vfs === undefined) return [new Uint8Array(), `File ${path.rawPath} is unavailable.\n`]
    // bc opens a directory and fails reading it; asked first, since a store
    // may answer a directory's read as missing, or with bytes.
    if ((await ctx.vfs.stat(path)).type === FileType.DIRECTORY) return [new Uint8Array(), failed]
    return [await ctx.vfs.read(path), null]
  } catch (err) {
    if (isEisdir(err)) return [new Uint8Array(), failed]
    if (isFsError(err)) return [new Uint8Array(), `File ${path.rawPath} is unavailable.\n`]
    throw err
  }
}

/**
 * bc's file operands with their globs expanded, as the shell would have; a
 * word that matches nothing stays as typed, and bc cannot open it.
 */
export async function expanded(paths: PathSpec[], ctx: Context): Promise<PathSpec[]> {
  if (ctx.vfs === undefined || paths.every((path) => path.resolved)) return paths
  return commandFiles(ctx, paths).resolveGlob(paths)
}

export function bc(
  _client: BackendClient,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, specOf('bc'))
  const config: { math_mode: boolean; line_length: string | null; files: string[] } = {
    math_mode: fl.asBool('mathlib'),
    line_length: ctx.env?.BC_LINE_LENGTH ?? null,
    files: [],
  }
  const source = ctx.stdin ?? new Uint8Array()
  const io = new IOResult()
  const errors: Uint8Array[] = []
  let inputStarted = false
  const input =
    source instanceof Uint8Array
      ? source
      : {
          [Symbol.asyncIterator]() {
            const iterator = source[Symbol.asyncIterator]()
            inputStarted = true
            return iterator
          },
        }
  async function* output(): AsyncGenerator<Uint8Array> {
    // GNU bc runs the files in order, then standard input, as one program.
    // It opens a file once the ones before it have run, so quit or halt
    // leaves the rest unread, and a file it cannot read ends the run there,
    // exit 1.
    const operands = await expanded(paths, ctx)
    // A name is bytes, which travel one character each.
    config.files = operands.map((path) => String.fromCharCode(...encodeText(path.rawPath)))
    const stream = await openStream('bc', config)
    const budget = new YieldBudget(ctx.signal)
    async function* fed(piece: ByteSource): AsyncGenerator<Uint8Array> {
      for await (const chunk of chunks(piece, ctx.signal)) {
        await budget.run()
        yield* drained(stream, stream.feed(chunk), io, budget, errors)
        if (stream.done()) return
      }
    }
    let refusal: string | null = null
    try {
      for (const [index, path] of operands.entries()) {
        if (stream.done()) break
        const [data, refused] = await readFile(path, ctx)
        refusal = refused
        if (refusal !== null) break
        yield* fed(data)
        yield* drained(stream, stream.endInput(index), io, budget, errors)
      }
      if (refusal === null && !stream.done()) {
        try {
          yield* fed(input)
        } catch (err) {
          if (!isReadFailure(err)) throw err
          // Standard input opened already, so only its read fails (a
          // directory), which bc's scanner words as a file's.
          refusal = unreadable('(standard_in)')
        }
      }
      if (refusal !== null) {
        // bc stops at the input it cannot read: a statement or comment the
        // files before it left open never runs.
        errors.push(encodeText(refusal))
        io.stderr = new Diagnostics(errors, errors.length)
        io.exitCode = 1
        return
      }
      yield* drained(stream, stream.finish(), io, budget, errors)
    } finally {
      // Snapshots serve reads while output drains; once it stops, the
      // command record copies stderr only as bytes, so join it once.
      if (errors.length > 0) io.stderr = concat(errors)
      stream.close()
    }
  }
  return Promise.resolve([
    new OutputStream(output(), async () => {
      if (!inputStarted) await closeQuietly(source)
    }),
    io,
  ])
}

export const GENERAL_BC = command({
  name: 'bc',
  vfs: null,
  spec: specOf('bc'),
  fn: bc,
})
