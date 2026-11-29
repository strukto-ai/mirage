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

import { getText } from '../../../../shell/helpers.ts'
import { NodeType as NT, type TSNodeLike } from '../../../../shell/types.ts'

export const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*/
export const ESCAPED_RE = /\\[\s\S]/g
// What stands in a word's bare spelling for anything not typed bare: an
// escaped character, or a whole quoted or expanded piece.
export const QUOTED = '\0'

/**
 * A word as typed, with one `QUOTED` for each escaped character and for each
 * quoted or expanded piece, so what is left is only what bash reads as
 * syntax.
 */
function bare(node: TSNodeLike): string {
  const pieces = node.type === NT.CONCATENATION ? node.children : [node]
  return pieces
    .map((piece) =>
      piece.type === NT.WORD || piece.type === NT.NUMBER
        ? getText(piece).replace(ESCAPED_RE, QUOTED)
        : QUOTED,
    )
    .join('')
}

/**
 * Where the bracket opened at `at` closes, over any pair nested inside it;
 * null when it never does.
 */
function closing(spelled: string, at: number): number | null {
  let depth = 0
  for (let index = at; index < spelled.length; index++) {
    if (spelled[index] === '[') depth += 1
    else if (spelled[index] === ']') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return null
}

/**
 * Whether bash reads a word as an assignment: a name, a subscript perhaps,
 * then `=` or `+=`, all of it typed bare. The subscript runs to the bracket
 * that closes it, whatever is nested, quoted or expanded inside: `k[a[1]]=`,
 * `k[']']=` and `k[$(echo ])]=` are assignments, `k[a[1]=` and `k[a][b]=`
 * are not (bash 5.2).
 */
function assigns(node: TSNodeLike): boolean {
  const spelled = bare(node)
  const name = NAME_RE.exec(spelled)
  if (name === null) return false
  let at = name[0].length
  if (spelled.startsWith('[', at)) {
    const close = closing(spelled, at)
    if (close === null) return false
    at = close + 1
  }
  return spelled.startsWith('=', at) || spelled.startsWith('+=', at)
}

/**
 * Which words of a command bash reads as assignments. Such a word neither
 * splits nor globs: `alias ll=ls*` keeps its star and `alias k=$v` stays
 * one word, as the same words after `export` do.
 *
 * The reading is the parser's, made on the words as typed: the command word
 * spelled `alias` with nothing quoted, and a word opening with a bare name
 * and its `=`. So `\alias k=*`, `alias 'k'=*`, `alias $n=*` and `command
 * alias k=*` split and glob like any other word, and so does a name that is
 * no identifier (`alias ll-a=*`), bash 5.2. export, declare, typeset,
 * readonly and local are not read here: the grammar parses their
 * assignments as assignments. `parts` are the command's word nodes, name
 * first, the env prefix dropped. Mirrors Python's assignment_words.
 */
export function assignmentWords(parts: readonly TSNodeLike[]): boolean[] {
  const head = parts[0]
  if (head === undefined || getText(head) !== 'alias') return parts.map(() => false)
  return parts.map((part, at) => at > 0 && assigns(part))
}
