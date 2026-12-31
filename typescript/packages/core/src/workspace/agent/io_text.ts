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

import { chunks } from '../../io/cooperative.ts'
import { checkMemory } from '../../io/memory.ts'
import { ByteSpool } from '../../io/spool.ts'
import { PolicyDenied, describeDecision } from '../../policy/errors.ts'
import type { PolicyDecision } from '../../types.ts'
import type { ExecuteResult } from '../workspace/types.ts'
import { errorVirtualPath, fsStrerror } from '../../errors/fs.ts'
import { READ_BYTES } from './constants.ts'
import { ReadTooLongError } from './errors.ts'

/** Keep only the requested lines, even when a skipped line spans chunks. */
export async function* lineWindow(
  source: AsyncIterable<Uint8Array>,
  skip: number,
  limit: number,
): AsyncIterable<Uint8Array> {
  for await (const data of chunks(source)) {
    if (limit === 0) return
    let start = 0
    while (skip > 0) {
      start = data.indexOf(10, start) + 1
      if (start === 0) break
      skip--
    }
    if (skip > 0) continue
    let end = start
    while (limit > 0) {
      const found = data.indexOf(10, end)
      if (found < 0) {
        end = data.byteLength
        break
      }
      end = found + 1
      limit--
    }
    if (end > start) yield data.subarray(start, end)
    if (limit === 0) return
  }
}

/** The lines `lineWindow` keeps, held whole: refused past `READ_BYTES`. */
export async function heldLines(
  source: AsyncIterable<Uint8Array>,
  skip: number,
  limit: number,
): Promise<Uint8Array> {
  const held = new ByteSpool(READ_BYTES)
  let newline = false
  for await (const data of lineWindow(source, skip, limit)) {
    const room = READ_BYTES - held.size
    newline ||= data.subarray(0, room).includes(10)
    if (data.byteLength > room) {
      const most = `${String(READ_BYTES / 1024 / 1024)} MiB`
      throw new ReadTooLongError(
        newline
          ? `the lines asked for are over ${most}; read fewer with limit`
          : `line ${String(skip + 1)} is over ${most}; read part of it in a command, as with cut -c`,
      )
    }
    checkMemory(held.size + data.byteLength)
    await held.append(data)
  }
  return held.read(0, held.size)
}

/**
 * A file held whole, or, once it proves longer than `READ_BYTES`, its stream
 * again from the start.
 */
export async function wholeOrStream(
  source: AsyncIterable<Uint8Array>,
): Promise<Uint8Array | AsyncIterable<Uint8Array>> {
  const iterator = chunks(source)
  const held = new ByteSpool(READ_BYTES)
  let long = false
  try {
    for (;;) {
      const next = await iterator.next()
      if (next.done === true) return await held.read(0, held.size)
      const data = next.value
      if (held.size + data.byteLength > READ_BYTES) {
        long = true
        return (async function* () {
          try {
            yield* held.stream()
            await held.close()
            yield data
            yield* iterator
          } finally {
            await iterator.return?.()
          }
        })()
      }
      checkMemory(held.size + data.byteLength)
      await held.append(data)
    }
  } finally {
    if (!long) await iterator.return?.()
  }
}

export function decode(value: Uint8Array | null | undefined): string {
  if (value === null || value === undefined) return ''
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(value)
}

/**
 * The one line a text surface appends for a refusal, newline included, or
 * the empty string when there is no record. The refusal's stderr is the
 * bare `Permission denied` or the path's own error, which never says why.
 * Mirrors Python's `decision_line`.
 */
export function decisionLine(decision: PolicyDecision | null): string {
  if (decision === null) return ''
  return `${describeDecision(decision)}\n`
}

/**
 * Append the refusal's reason as one more line after the shell's own
 * output, for a surface that hands the agent text.
 */
export function withDecision(text: string, decision: PolicyDecision | null): string {
  const line = decisionLine(decision)
  if (line === '' || text === '') return text || line
  return text.endsWith('\n') ? `${text}${line}` : `${text}\n${line}`
}

/**
 * A tool's failure as the agent reads it: a filesystem error as
 * `<path>: <phrase>` (a policy's refusal reads as `Permission denied`),
 * or the phrase alone when no path was stamped and the message adds
 * nothing, anything else in its own words, then the refusal's line when a
 * policy refused the op. Mirrors Python's `error_text`.
 */
export function errorText(error: unknown): string {
  const strerror = fsStrerror(error)
  const message = error instanceof Error ? error.message : String(error)
  const stamped =
    strerror !== null && typeof (error as { virtualPath?: unknown }).virtualPath === 'string'
  const words =
    strerror === null
      ? message
      : stamped
        ? `${errorVirtualPath(error)}: ${strerror}`
        : message === '' || message === strerror
          ? strerror
          : `${message}: ${strerror}`
  return withDecision(`Error: ${words}`, error instanceof PolicyDenied ? error.decision : null)
}

export function ioToStr(io: ExecuteResult): string {
  const stdout = io.stdoutText
  const stderr = io.stderrText
  let text = stdout
  if (stderr) text = stdout ? `${stdout}\n${stderr}` : stderr
  return withDecision(text, io.decision)
}

/**
 * The edit tools' one substitution: `content` with `oldString` replaced
 * once, or everywhere under `replaceAll`, beside how many times it occurs.
 * The replacement is literal (no `$&` or `$1` expansion), as Python's
 * `str.replace` is; a count other than one without `replaceAll` is the
 * caller's refusal to word. Mirrors Python's `replace_text`.
 */
export function replaceText(
  content: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): [string, number] {
  const parts = content.split(oldString)
  const text = replaceAll ? parts.join(newString) : content.replace(oldString, () => newString)
  return [text, parts.length - 1]
}
