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

import { byteView } from '../../../shell/bytes.ts'
import { IOResult } from '../../../io/types.ts'
import { openStream, type OpenStream } from '../../../rs/stream.ts'
import { StreamRefusal } from '../../../rs/errors.ts'
import { refused } from '../../../rs/scan.ts'
import type { FilterStream, JsonValue, PathSpec } from '../../../types.ts'
import type { CommandFnResult, Context } from '../../config.ts'
import { resolveSource, streamOutput } from '../utils/stream.ts'
import type { FlagValue } from '../../spec/types.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { specOf } from '../../spec/builtins.ts'

/** tr's stream configuration: its operands as typed and its options.
 * Mirrors Python's `_tr_config`. */
function trConfig(texts: readonly string[], fl: FlagView): Record<string, JsonValue> {
  return {
    operands: texts.map((text) => byteView(text)),
    delete: fl.asBool('delete'),
    squeeze: fl.asBool('squeeze_repeats'),
    complement: fl.asBool('C') || fl.asBool('complement'),
    truncate_set1: fl.asBool('truncate_set1'),
  }
}

/** tr's engine over its sets, or tr's refusal of its operands. Mirrors
 * Python's `tr_engine`. */
export async function trEngine(
  texts: readonly string[],
  bag: Record<string, FlagValue>,
): Promise<OpenStream | IOResult> {
  try {
    return await openStream('tr', trConfig(texts, new FlagView(bag, specOf('tr'))))
  } catch (err) {
    if (!(err instanceof StreamRefusal)) throw err
    return refused(err)
  }
}

/**
 * The stream a tr line runs as: tr reads nothing but its standard input, so
 * any line with its two sets at most; null for one with more, which reads its
 * third operand as a file. Mirrors Python's `filter_stream`.
 */
export function filterStream(
  fl: FlagView,
  operands: readonly (string | PathSpec)[],
  _env: Readonly<Record<string, string>>,
  _cwd: string,
): FilterStream | null {
  const texts = operands.filter((operand): operand is string => typeof operand === 'string')
  if (texts.length !== operands.length || texts.length > 2) return null
  return { kind: 'tr', config: trConfig(texts, fl), requests: false }
}

export function trGeneric(
  engine: OpenStream,
  paths: PathSpec[],
  ctx: Context,
  stream: (p: PathSpec) => AsyncIterable<Uint8Array>,
): CommandFnResult {
  const first = paths[0]
  const source = first === undefined ? resolveSource(ctx.stdin) : stream(first)
  return [streamOutput(engine, source, ctx.signal), new IOResult()]
}
