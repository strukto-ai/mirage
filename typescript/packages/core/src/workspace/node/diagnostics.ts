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

import { checkMemory } from '../../io/memory.ts'
import { Channel } from '../../shell/console/index.ts'
import { shellVoice } from '../../shell/voice.ts'
import { encodeText } from '../../shell/bytes.ts'
import { getText } from '../../shell/helpers.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import { concat } from '../../stdlib/bytes.ts'
import type { EvaluationContext } from '../evaluation.ts'

/** The stderr a statement's expansions left, in the order they spoke: a
 * text diagnostic in bash's words, prefixed with the builtin the statement
 * names when bash names one (a null `node` is a compound command, which
 * names none), and bytes (a substitution's own stderr) verbatim. Mirrors
 * Python's diagnostic_stderr. */
export function diagnosticStderr(node: TSNodeLike | null, context: EvaluationContext): Uint8Array {
  if (context.frame.diagnostics.length === 0) return new Uint8Array()
  let prefix: string | undefined
  return concat(
    context.frame.diagnostics.map((message) => {
      if (typeof message !== 'string') return message
      prefix ??= diagnosticPrefix(node)
      return encodeText(prefix + message + '\n')
    }),
  )
}

/**
 * Write what the running statement's words have said, ahead of what comes
 * next: a substitution, or the command itself. Answers what writes there after
 * it, for a substitution, whose stderr is its shell's; null when it is all kept
 * for the statement's end. Mirrors Python's speak.
 */
export async function speak(
  context: EvaluationContext,
): Promise<((data: Uint8Array) => Promise<void>) | null> {
  const { diagnostics, errors, spoken } = context.frame
  if (errors === null) return null
  const [node, sink] = errors
  let held = spoken.reduce((size, part) => size + part.byteLength, 0)
  const say = async (data: Uint8Array): Promise<void> => {
    held += data.byteLength
    checkMemory(held)
    spoken.push(data)
    await sink.emit(Channel.STDERR, data)
  }
  const said = diagnosticStderr(node, context)
  diagnostics.length = 0
  if (said.byteLength > 0) await say(said)
  return say
}

function diagnosticPrefix(node: TSNodeLike | null): string {
  const head = node === null ? '' : (getText(node).trimStart().split(/\s+/, 1)[0] ?? '')
  if (['export', 'declare', 'local', 'readonly', 'read', 'printf', 'let'].includes(head)) {
    return `${shellVoice()}${head}: `
  }
  return shellVoice()
}
