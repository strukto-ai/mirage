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

import * as z from 'zod'
import { yieldBytes } from '../io/stream.ts'
import { StreamRefusal } from '../rs/errors.ts'
import { closeStream, openStream, streamOutputChunks, type OpenStream } from '../rs/stream.ts'
import { byteView, textView } from '../shell/bytes.ts'
import type { JsonValue } from '../types.ts'
import { materialize } from '../io/types.ts'

/** Why a decoder refused one input, in its program's words; `progress`
 * holds, for each reason, the input an xz decoder had taken and the output
 * it had made when it said it, which `xz -v` frames the line with, null
 * for a line xz says bare, and stays empty from the other codecs. Mirrors
 * Python's `GzipDataError`. */
export class GzipDataError extends Error {
  readonly reasons: readonly string[]
  readonly fatal: boolean

  constructor(
    reasons: readonly string[],
    fatal: boolean,
    readonly exitCode = 1,
    readonly keepsOutput = false,
    readonly firstHeader = false,
    readonly progress: readonly (readonly [number, number] | null)[] = [],
  ) {
    super(reasons.join('\n'))
    this.name = 'GzipDataError'
    this.reasons = reasons
    this.fatal = fatal
  }

  /** gzip's lines for the failure, the input named `label`. */
  render(label: string): string {
    return this.reasons.map((reason) => `${reason.split('{}').join(label)}\n`).join('')
  }
}

const gzipFailure = z
  .object({
    reasons: z.array(z.string()),
    fatal: z.boolean(),
    exit_code: z.number().int(),
    keeps_output: z.boolean(),
    first_header: z.boolean(),
    progress: z.array(z.tuple([z.number().int(), z.number().int()]).nullable()),
  })
  .strict()

const codecReport = z
  .object({
    failure: gzipFailure.optional(),
    writes: z.array(z.tuple([z.number().int(), z.number().int()])).default([]),
    said: z.array(z.tuple([z.number().int(), z.string()])).default([]),
  })
  .strict()

/** What a codec's program has written since it was last asked: its
 * output's writes in order, each run of one size as the size and how many,
 * and on standard error bzip2 -vv's account of its blocks, each piece with
 * the bytes of output written before it. Mirrors Python's `CodecNotes`. */
export interface CodecNotes {
  readonly writes: readonly (readonly [number, number])[]
  readonly said: readonly (readonly [number, string])[]
}

const gzipFacts = z
  .object({
    name: z
      .string()
      .transform((view) => textView(view))
      .nullable()
      .default(null),
    mtime: z.number().int().default(0),
    header: z.number().int().default(0),
    compressed: z.number().int().default(0),
    crc: z.number().int().default(0),
    size: z.number().int().default(0),
  })
  .strict()

/** What `gzip -l` and `-v` read off an input besides its data: the first
 * member's stored name (null for none) and time (0 for none), the bytes
 * its header and trailer take (none once a second member follows, as the
 * reference counts them), the bytes read, and the CRC and length the
 * input's last eight bytes claim. Mirrors Python's `GzipFacts`. */
export type GzipFacts = z.infer<typeof gzipFacts>

// The codec's failure not yet thrown, its notes told first. Mirrors Python's
// `_failure`.
function failure(stream: OpenStream, onNotes?: (notes: CodecNotes) => void): GzipDataError | null {
  const said = stream.takeStderr()
  if (said.byteLength === 0) return null
  const report = codecReport.parse(JSON.parse(new TextDecoder().decode(said)))
  if (onNotes !== undefined && (report.writes.length > 0 || report.said.length > 0))
    onNotes({ writes: report.writes, said: report.said })
  const record = report.failure
  if (record === undefined) return null
  return new GzipDataError(
    record.reasons,
    record.fatal,
    record.exit_code,
    record.keeps_output,
    record.first_header,
    record.progress,
  )
}

function facts(stream: OpenStream, onFacts?: (facts: GzipFacts) => void): void {
  if (onFacts !== undefined)
    onFacts(gzipFacts.parse(JSON.parse(new TextDecoder().decode(stream.metadata()))))
}

// `error`, the facts told first when the output is kept, since gunzip -N still
// names and dates it from the header. Mirrors Python's `_raised`.
function raised(
  stream: OpenStream,
  error: GzipDataError,
  onFacts?: (facts: GzipFacts) => void,
): GzipDataError {
  if (error.keepsOutput) facts(stream, onFacts)
  return error
}

function* output(
  stream: OpenStream,
  data: Uint8Array,
  onFacts?: (facts: GzipFacts) => void,
  onNotes?: (notes: CodecNotes) => void,
): Generator<Uint8Array> {
  const error = failure(stream, onNotes)
  if (data.byteLength > 0) yield data
  if (error !== null) throw raised(stream, error, onFacts)
}

async function* codecStream(
  source: AsyncIterable<Uint8Array>,
  config: Readonly<Record<string, JsonValue>>,
  onFacts?: (facts: GzipFacts) => void,
  onNotes?: (notes: CodecNotes) => void,
): AsyncGenerator<Uint8Array, void> {
  const stream = await openStream('compress', config)
  try {
    for await (const data of streamOutputChunks(stream, source, undefined, false)) {
      yield* output(stream, data, onFacts, onNotes)
    }
    const error = failure(stream, onNotes)
    if (error !== null) throw raised(stream, error, onFacts)
    facts(stream, onFacts)
  } catch (error) {
    if (!(error instanceof StreamRefusal)) throw error
    if (error.output.byteLength > 0) yield error.output
    throw new Error(error.message)
  } finally {
    await closeStream(stream)
  }
}

/** Encode one member through the shared codec. */
export async function gzip(
  bytes: Uint8Array,
  name = '',
  level: number | null = null,
): Promise<Uint8Array> {
  return materialize(gzipCompressStream(yieldBytes(bytes), level, name))
}

export async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  return materialize(gunzipStream(yieldBytes(bytes)))
}

/** Encode bounded chunks and close an abandoned source; `mtime` is the
 * time the header stores, 0 for none. */
export function gzipCompressStream(
  source: AsyncIterable<Uint8Array>,
  level: number | null = null,
  name = '',
  mtime = 0,
): AsyncGenerator<Uint8Array, void> {
  return codecStream(source, {
    operation: 'encode',
    format: 'gzip',
    level: level ?? -1,
    name: byteView(name),
    mtime,
  })
}

/** Decode members and retain bytes produced before a checked failure;
 * `onFacts` hears the input's facts once it decodes whole. */
export function gunzipStream(
  source: AsyncIterable<Uint8Array>,
  test = false,
  passthrough = false,
  onFacts?: (facts: GzipFacts) => void,
): AsyncGenerator<Uint8Array, void> {
  return codecStream(source, { operation: 'decode', format: 'gzip', test, passthrough }, onFacts)
}

/** Compress with `xz` or `bzip2`; a level of -1 is the format's default,
 * `options` the format's other settings, such as xz's check, -e and thread
 * count, and `onNotes` hears, before the output they cover, the writes
 * bzip2 makes and what it says of its blocks. */
export function encodeStream(
  source: AsyncIterable<Uint8Array>,
  codec: string,
  level: number,
  options: Readonly<Record<string, JsonValue>> = {},
  onNotes?: (notes: CodecNotes) => void,
): AsyncGenerator<Uint8Array, void> {
  return codecStream(
    source,
    { operation: 'encode', format: codec, level, ...options },
    undefined,
    onNotes,
  )
}

/** What `xz -vv` says of its encoder before it reads any input: the
 * filter chain, the threads a threaded encoder may use, and the memory the
 * encoder and a decoder of its output need. `codec` is the format written
 * (`xz`, `lzma` or `raw`), `level` the preset (-1 for the default),
 * `threads` the threads a threaded encoder may use, and `options` hold
 * `extreme` (-e) and `threaded`. Mirrors Python's describe_encoder. */
export async function describeEncoder(
  codec: string,
  level: number,
  threads: number,
  options: Readonly<Record<string, JsonValue>> = {},
): Promise<string[]> {
  const config = { operation: 'describe', format: codec, level, threads, ...options }
  const text = new TextDecoder().decode(
    await materialize(codecStream(yieldBytes(new Uint8Array(0)), config)),
  )
  return text.replace(/\n$/, '').split('\n')
}

/** Decompress `xz` or `bzip2`; `test` only checks the input, `options`
 * are the format's other settings, such as xz's -dcf passthrough,
 * `onFacts` hears, once the input is decoded or its output stands, the
 * input xz's decoder took as `compressed` (bzip2 tells nothing), and
 * `onNotes` hears, before the output they cover, the writes bzip2 makes
 * and what it says of its blocks. */
export function decodeStream(
  source: AsyncIterable<Uint8Array>,
  codec: string,
  test = false,
  options: Readonly<Record<string, JsonValue>> = {},
  onFacts?: (facts: GzipFacts) => void,
  onNotes?: (notes: CodecNotes) => void,
): AsyncGenerator<Uint8Array, void> {
  return codecStream(
    source,
    { operation: 'decode', format: codec, test, ...options },
    onFacts,
    onNotes,
  )
}

/** An input's facts read the way `gzip -l` reads them: checked whole, as
 * `-t` checks it, with nothing written. Throws `GzipDataError` when the
 * input does not decode. */
export async function readGzipFacts(source: AsyncIterable<Uint8Array>): Promise<GzipFacts> {
  const found: GzipFacts[] = []
  for await (const _ of codecStream(
    source,
    { operation: 'decode', format: 'gzip', list: true },
    (facts) => found.push(facts),
  )) {
    void _
  }
  const facts = found[0]
  if (facts === undefined) throw new Error('gzip listing ended without facts')
  return facts
}
