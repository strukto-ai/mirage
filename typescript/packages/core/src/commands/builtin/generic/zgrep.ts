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

import { encodeText, utf8Locale } from '../../../shell/bytes.ts'
import { specOf } from '../../spec/builtins.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { IOResult, materialize } from '../../../io/types.ts'
import type { PathSpec, StatFn } from '../../../types.ts'
import type { CommandFnResult, Context } from '../../types.ts'
import { matcherSyntax, resolvePattern } from '../grep_pattern.ts'
import { UsageError } from '../../errors.ts'
import { GREP_STDIN_LABEL, STDIN_OPERAND } from '../utils/constants.ts'
import { linkResolver } from '../utils/links.ts'
import { operandLabel } from '../utils/stream.ts'
import { decompressInputs } from './decompress.ts'
import { endsEarly, maxCount } from './grep.ts'
import type { GrepFlags } from '../types.ts'
import { exitCodeFor } from '../grep_scan.ts'
import { openGrep, streamConfig, streamInput } from '../grep_stream.ts'
import { OutputStream, closeQuietly, ensureStream } from '../../../io/stream.ts'
import { closeStream, type OpenStream } from '../../../rs/stream.ts'
import { concat } from '../../../stdlib/bytes.ts'

const ZGREP_NO_PATTERN = "zgrep: missing pattern; try `zgrep --help' for help"

function parseFlags(fl: FlagView, neverMatch: boolean): GrepFlags {
  // -l and -L list names whatever -q says, and -l wins in either order
  // (zgrep 1.13).
  const filesOnly = fl.asBool('files_with_matches')
  const filesWithoutMatch = fl.asBool('files_without_match') && !filesOnly
  const count = maxCount(fl)
  return {
    ignoreCase: fl.asBool('ignore_case'),
    invert: fl.asBool('invert_match'),
    countOnly: fl.asBool('count'),
    filesOnly,
    filesWithoutMatch,
    lineNumbers: fl.asBool('line_number'),
    byteOffsets: fl.asBool('byte_offset'),
    fixedString: fl.asBool('fixed_strings') && !neverMatch,
    syntax: matcherSyntax(fl),
    withFilename: fl.asBool('with_filename'),
    noFilename: fl.asBool('no_filename'),
    onlyMatching: fl.asBool('only_matching'),
    quiet: fl.asBool('quiet') && count !== 0 && !filesOnly && !filesWithoutMatch,
    wholeWord: fl.asBool('word_regexp'),
    lineRegexp: fl.asBool('line_regexp'),
    maxCount: count,
    noMessages: false,
    recursive: false,
    afterContext: null,
    beforeContext: null,
    binaryMode: 'binary',
    filters: { fileGlobs: [], excludeDir: [] },
  }
}

export async function zgrepGeneric(
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
  read: (p: PathSpec) => AsyncIterable<Uint8Array>,
  stat?: StatFn,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, specOf('zgrep'))
  const resolution = await resolvePattern('zgrep', texts, fl, read)
  if (resolution.error !== null) {
    return [null, new IOResult({ exitCode: 2, stderr: encodeText(resolution.error) })]
  }
  if (resolution.pattern === null) {
    return [null, new IOResult({ exitCode: 2, stderr: encodeText(ZGREP_NO_PATTERN + '\n') })]
  }
  const resolver = linkResolver(ctx)
  const decompressed = (p: PathSpec): ReturnType<typeof decompressInputs> =>
    decompressInputs([p], read, {
      stdin: ctx.stdin,
      toStdout: true,
      force: true,
      quiet: true,
      ...(stat !== undefined ? { stat } : {}),
      resolver,
    })
  let f: GrepFlags
  let stream: OpenStream
  let warnings: Uint8Array
  try {
    f = parseFlags(fl, resolution.neverMatch)
    const pattern = resolution.neverMatch ? null : resolution.pattern
    // The grep that zgrep runs on a file ends before it counts.
    if (endsEarly(f, pattern)) f.countOnly = false
    ;[stream, warnings] = await openGrep(
      streamConfig(
        f,
        f.maxCount === 0 ? null : pattern,
        utf8Locale(ctx.env),
        'none',
        fl.asList('file'),
      ),
    )
  } catch (err) {
    if (!(err instanceof UsageError)) throw err
    // Each file's grep refuses the line.
    const said: Uint8Array[] = []
    for (const p of paths.length > 0 ? paths : [STDIN_OPERAND]) {
      const [body, io] = await decompressed(p)
      await closeQuietly(body)
      said.push(await io.materializeStderr(), encodeText(err.message + '\n'))
    }
    return [null, new IOResult({ exitCode: err.exitCode, stderr: concat(said) })]
  }
  const showFilename = !f.noFilename && (f.withFilename || paths.length > 1)
  const result = new IOResult({ exitCode: 1 })
  async function* run(): AsyncGenerator<Uint8Array> {
    let anyMatch = false
    let failed = false
    try {
      for (const p of paths.length > 0 ? paths : [STDIN_OPERAND]) {
        const [body, io] = await decompressed(p)
        const selected = new IOResult({ exitCode: 1 })
        try {
          yield* streamInput(
            ensureStream(body ?? new Uint8Array()),
            stream,
            operandLabel(p, GREP_STDIN_LABEL),
            showFilename,
            selected,
            null,
            ctx.signal,
            true,
            p.rawPath,
          )
        } finally {
          anyMatch ||= selected.exitCode === 0
          failed ||= io.exitCode === 1 || selected.exitCode === 2
          const diagnostic = concat([
            await io.materializeStderr(),
            warnings,
            await selected.materializeStderr(),
          ])
          if (diagnostic.length)
            result.stderr = concat([await materialize(result.stderr), diagnostic])
          result.exitCode = exitCodeFor(anyMatch, failed, false)
        }
      }
    } finally {
      await closeStream(stream)
    }
  }
  return [
    new OutputStream(run(), async () => {
      await closeStream(stream)
      await closeQuietly(ctx.stdin)
    }),
    result,
  ]
}
