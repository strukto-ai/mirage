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

import { SharedInput } from '../../../io/async_line_iterator.ts'
import {
  DeviceInput,
  DirectoryInput,
  IOResult,
  SizedInput,
  UnreadableInput,
  type ByteSource,
} from '../../../io/types.ts'
import { encodeText } from '../../../shell/bytes.ts'
import { inheritPipeReader } from '../../../shell/console/pipe.ts'
import { LineFacts, type PathSpec } from '../../../types.ts'
import type { CommandFn, Command, Context } from '../../types.ts'
import { specOf } from '../../spec/builtins.ts'
import { chunks } from '../../../io/cooperative.ts'
import type { FactsFn, GenericCommand, FilterStreamFn } from './adapter.ts'
import { BUILDERS } from './builders/index.ts'
import { type Reading, withReading } from './files.ts'
import { virtualFlags, virtualKey } from '../utils/paths.ts'
import { CommandCatalog, command } from '../../registry.ts'

/** Standard input cut into pieces with a yield between them; one read from a
 * regular file keeps answering that file's stat, and a device, a directory or
 * a descriptor no read can use, which hold no piece, stay themselves, a
 * descriptor's directory (`exec < dir`) too, so a command still learns what
 * is attached. Mirrors Python's rechunked. */
export function rechunked(
  stdin: ByteSource,
  signal: AbortSignal | undefined,
  split: boolean,
): ByteSource {
  if (
    stdin instanceof DeviceInput ||
    stdin instanceof DirectoryInput ||
    stdin instanceof UnreadableInput
  ) {
    return stdin
  }
  if (stdin instanceof SharedInput && stdin.directory !== null) return stdin.directory
  const pieces = chunks(stdin, signal, split)
  inheritPipeReader(stdin, pieces)
  if (stdin instanceof SharedInput && stdin.fstat !== null) {
    return new SizedInput(pieces, stdin.fstat, stdin.path, stdin)
  }
  return pieces
}

function bind(b: GenericCommand, vfs: string | null, stream: Reading['stream']): Command[] {
  // The builder reads its files under the command tier's guards: what it
  // reads, cut into pieces unless it passes its input through or cuts it
  // itself. Every call it makes is the dispatcher's, which judges each
  // itself. Stdin is cut the same way, under the invocation's abort and
  // deadline.
  const reading: Reading = { split: b.passThrough !== true && b.cutsInput !== true, stream }
  const fn: CommandFn = (client, paths, texts, ctx) => {
    if (ctx.vfs === undefined) {
      return [
        null,
        new IOResult({ exitCode: 1, stderr: encodeText(`${b.name}: no workspace files\n`) }),
      ]
    }
    const run: Context = {
      ...ctx,
      // The builder reaches every path through its files, so each is keyed
      // by its whole virtual path, as mirage's own commands are handed them,
      // even where a VFS registers this copy as its own.
      flags: virtualFlags(ctx.flags),
      // A builder that gives back what it leaves of a shared input cuts it
      // itself, so what it hands back takes the rest of the chunk it stopped
      // in.
      stdin:
        ctx.stdin === null || (b.givesBack === true && ctx.stdin instanceof SharedInput)
          ? ctx.stdin
          : rechunked(ctx.stdin, ctx.signal, reading.split),
    }
    return b.fn(client, paths.map(virtualKey), texts, withReading(run, reading))
  }
  return command({
    name: b.name,
    vfs,
    spec: specOf(b.name),
    fn,
    aggregate: b.aggregate ?? null,
    write: b.write === true,
  })
}

const BY_NAME = new Map(BUILDERS.map((b) => [b.name, b]))

/**
 * Every mount falls back to these after its VFS's own commands. Each reads
 * and writes through the session's files (`ctx.vfs`), so one set serves the
 * whole workspace. Mirrors Python's `GENERIC_COMMANDS`.
 */
export const GENERIC_COMMANDS = new CommandCatalog(BUILDERS.flatMap((b) => bind(b, null, null)))

/**
 * The default command `name`, which a mount runs when its VFS has no command
 * of that name. A VFS that replaces a command hands what the replacement does
 * not support to this one: `generic('grep').fn(client, paths, texts, ctx)`.
 * With `vfs`, the same command registered for that backend. Mirrors Python's
 * `generic`.
 */
export function generic(name: string, options: { vfs?: string } = {}): Command {
  if (!BY_NAME.has(name)) throw new Error(`no generic command named '${name}'`)
  if (options.vfs === undefined) return GENERIC_COMMANDS.require(name)
  return genericReading(name, { vfs: options.vfs })
}

/**
 * The generic command `name` registered for `vfs`, each operand streamed by
 * `stream` where it answers one (null keeps the dispatched read): `/dev`'s
 * endless `cat` and `head`. Mirrors Python's `generic_reading`.
 */
export function genericReading(
  name: string,
  options: {
    vfs: string
    stream?: (ctx: Context, path: PathSpec) => AsyncIterable<Uint8Array> | null
  },
): Command {
  const b = BY_NAME.get(name)
  if (b === undefined) throw new Error(`no generic command named '${name}'`)
  return new CommandCatalog(bind(b, options.vfs, options.stream ?? null)).require(name)
}

/**
 * What the generic command `name` declares a line of it does; a name with no
 * generic command declares nothing (`new LineFacts()`). Mirrors Python's
 * `declared_facts`.
 */
export function declaredFacts(name: string): LineFacts | FactsFn {
  return BY_NAME.get(name)?.facts ?? new LineFacts()
}

/**
 * How a line of the generic command `name` reads off the stream it runs as
 * when it reads nothing but its standard input; null for a name with no
 * generic command, or one that declares none. Mirrors Python's
 * `declared_stream`.
 */
export function declaredStream(name: string): FilterStreamFn | null {
  return BY_NAME.get(name)?.filterStream ?? null
}
