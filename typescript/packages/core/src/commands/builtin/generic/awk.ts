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

import { byteView, decodeText, encodeText } from '../../../shell/bytes.ts'
import { isStdin } from '../utils/stream.ts'
import { specOf } from '../../spec/builtins.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { share } from '../../../io/async_line_iterator.ts'
import { memoryRoom } from '../../../io/memory.ts'
import { IOResult, materialize } from '../../../io/types.ts'
import type { PathSpec, ReadStreamFn } from '../../../types.ts'
import type { CommandFnResult, Context } from '../../config.ts'
import { AWK_USAGE } from '../constants.ts'
import { type AwkFlags } from './awk_types.ts'
import { closeStream, openStream, serveRequests, type OpenStream } from '../../../rs/stream.ts'
import { StreamHost, tellErrors } from '../utils/stream_host.ts'

import { fsStrerror, isEnotdir, isMissingPath } from '../../../errors/fs.ts'
import { posixPhrase } from '../../../errors/posix.ts'
import { mountsOf, mountRoot } from '../utils/links.ts'
import { rstripSlash } from '../../../utils/slash.ts'

const ENC = new TextEncoder()

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
// What a program that may leave an operand unread says.
const LEAVES_UNREAD = /exit|BEGIN|ARG[CV]/

function parseFlags(ctx: Context): AwkFlags {
  const fl = new FlagView(ctx.flags, specOf('awk'))
  const assignments = fl.asList('v')
  const programFiles = fl.asPaths('f')
  return {
    fieldSeparators: fl.asList('F'),
    assignments,
    programFiles,
  }
}

/** Whether an operand is a `var=value` assignment, not a file: POSIX makes
 * it one when a name comes before its `=`. Mirrors Python's `is_assignment`. */
export function isAssignment(operand: string): boolean {
  return ASSIGNMENT.test(operand)
}

/** The operand whose mount runs the program: its first file. Mirrors
 * Python's `home_operand`. */
export function homeOperand(scopes: readonly PathSpec[]): PathSpec | null {
  for (const scope of scopes) {
    if (scope.rawPath !== '' && !isStdin(scope) && !isAssignment(scope.rawPath)) {
      return scope
    }
  }
  return scopes[0] ?? null
}

/**
 * Whether the mount awk runs on serves an operand. A line whose operands span
 * mounts runs awk once, on its first file's mount; an operand another mount
 * serves is read through the dispatcher. Outside a workspace (no name plane)
 * every operand is the mount's own.
 */
export function servedHere(ctx: Context, path: PathSpec): boolean {
  const mounts = mountsOf(ctx)
  if (mounts === undefined) return true
  const home = mountRoot(ctx)
  return rstripSlash(mounts.rootOf(path.virtual)) === home
}

/**
 * Run the program, yielding standard output as it settles; what it says on
 * stderr goes to a reader keeping errors among the output before the chunk
 * that follows it. Mirrors Python's `_awk_stream`.
 */
async function* awkStream(
  stream: OpenStream,
  host: StreamHost,
  io: IOResult,
  signal?: AbortSignal,
): AsyncIterable<Uint8Array> {
  let told = 0
  try {
    for await (const chunk of serveRequests(stream, host, signal)) {
      told = await tellErrors(host.errors, told, io)
      yield chunk
    }
    io.exitCode = stream.status()
  } finally {
    try {
      io.stderr = await host.errors.output(told)
    } finally {
      try {
        await host.close()
      } finally {
        await closeStream(stream)
      }
    }
  }
}

/**
 * Run an awk program over the operands or stdin. `readOperands` fetches the
 * data files together, for a program that reads them all: one that never says
 * `exit`, nor `BEGIN`, which alone reads none, nor names the operands it is
 * still to read. Mirrors Python's awk_generic.
 */
export async function awkGeneric(
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
  stream: ReadStreamFn,
  readOperands?: (paths: readonly PathSpec[], options: { stops: boolean }) => void,
): Promise<CommandFnResult> {
  const f = parseFlags(ctx)
  const host = new StreamHost(
    paths,
    stream,
    // The commands it runs read on from where it stands.
    { ...ctx, stdin: share(ctx.stdin) },
    true,
    '',
    (path) => servedHere(ctx, path),
    false,
    undefined,
    true,
  )
  let program: string
  if (f.programFiles.length > 0) {
    const pieces: string[] = []
    for (const programFile of f.programFiles) {
      try {
        const source = isStdin(programFile) ? host.stdinView() : stream(programFile)
        pieces.push(decodeText(await materialize(source)))
      } catch (err) {
        // GNU awk exits 2 when a -f program file cannot be opened;
        // anything that is not absence keeps propagating.
        if (!isMissingPath(err) && !isEnotdir(err)) throw err
        const msg = `awk: ${programFile.rawPath}: ${fsStrerror(err) ?? posixPhrase('ENOENT')}`
        return [null, new IOResult({ exitCode: 2, stderr: encodeText(`${msg}\n`) })]
      }
    }
    program = pieces.join('\n')
  } else if (texts.length > 0 && texts[0] !== undefined) {
    program = texts[0]
  } else {
    return [null, new IOResult({ exitCode: 2, stderr: ENC.encode(`${AWK_USAGE}\n`) })]
  }

  // An empty operand names no file and mawk skips it, as it does an
  // operand ARGV no longer holds; a `var=value` operand is assigned when
  // the input reaches it. FILENAME reports the operand as typed.
  const limit = memoryRoom()
  const engine = await openStream('awk', {
    program: byteView(program),
    operands: paths.map((p) => byteView(p.rawPath)),
    assignments: f.assignments.map((a) => byteView(a)),
    fs: f.fieldSeparators.map((s) => byteView(s)),
    environ: Object.entries(ctx.env ?? {}).map(([name, value]) => byteView(`${name}=${value}`)),
    ...(limit === null ? {} : { memory: limit }),
  })
  if (!engine.busy()) {
    const stderr = engine.takeStderr()
    engine.close()
    return [null, new IOResult({ exitCode: 2, stderr })]
  }
  if (
    readOperands !== undefined &&
    !LEAVES_UNREAD.test(program) &&
    !paths.some((p) => p.rawPath.startsWith('ARGC='))
  ) {
    readOperands(
      paths.filter((p) => !isAssignment(p.rawPath) && servedHere(ctx, p)),
      { stops: true },
    )
  }
  const io = new IOResult()
  return [awkStream(engine, host, io, ctx.signal), io]
}
