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

import { type TSNodeLike, NodeType } from '../../shell/types.ts'
import { type Word, readWord, wordValue } from './inner_lines.ts'
import { NAMEREFS, DECLARES, STORES } from './constants.ts'
import { getText } from '../../shell/helpers.ts'
import { wordsOf } from './walk.ts'

/**
 * The first node anywhere on a line (a function body or a substitution's
 * included) that sets one of `names`, with the name: an assignment, a loop
 * variable, a `declare -n` aimed at one, or a builtin storing into one (`read`,
 * `mapfile`, `readarray`, `getopts`, `printf -v`); null when there is none.
 */
export function written(
  root: TSNodeLike,
  names: ReadonlySet<string>,
): readonly [TSNodeLike, string] | null {
  const stack: TSNodeLike[] = [root]
  while (stack.length > 0) {
    const node = stack.pop()
    if (node === undefined) break
    const name = sets(node, names)
    if (name !== null) return [node, name]
    // A declaration read its assignments' names; only their values are left
    // to walk.
    const kids =
      node.type === NodeType.DECLARATION_COMMAND
        ? node.children.flatMap((kid) =>
            kid.type === NodeType.VARIABLE_ASSIGNMENT ? [...kid.children] : [kid],
          )
        : [...node.children]
    stack.push(...kids.reverse())
  }
  return null
}

/**
 * The one of `names` a declaration builtin's words set, as `sets` answers;
 * none when `declare`, `typeset` or `local` only prints (`-p`, `-f`, `-F`).
 */
function declared(head: string, words: readonly Word[], names: ReadonlySet<string>): string | null {
  if (NAMEREFS.has(head)) {
    for (const word of words) {
      if (word.text === null || !word.text.startsWith('-') || word.text === '--') break
      if (/[pfF]/.test(word.text)) return null
    }
  }
  for (const word of words) {
    if (word.text === null) return head
    if (NAMEREFS.has(head) && word.text.startsWith('-') && word.text.includes('n')) return head
    const name = word.text.split('=', 1)[0]?.split('[', 1)[0] ?? ''
    if (names.has(name)) return name
  }
  return null
}

/**
 * The one of `names` a node sets itself (an element of it included), null
 * when it sets none. A node setting a variable the gate cannot name (a
 * `declare -n` nameref, a store into a word only the run expands) answers with
 * its command's name.
 */
function sets(node: TSNodeLike, names: ReadonlySet<string>): string | null {
  const kids = node.children
  if (node.type === NodeType.EXPANSION && !kids.some((k) => k.type === ':=' || k.type === '=')) {
    return null
  }
  if (
    node.type === NodeType.VARIABLE_ASSIGNMENT ||
    node.type === NodeType.FOR_STATEMENT ||
    node.type === NodeType.EXPANSION
  ) {
    for (let kid of kids.slice(0, 3)) {
      if (kid.type === NodeType.SUBSCRIPT && kid.children[0] !== undefined) kid = kid.children[0]
      if (kid.type === NodeType.VARIABLE_NAME && names.has(getText(kid))) return getText(kid)
    }
    return null
  }
  if (node.type === NodeType.DECLARATION_COMMAND) {
    const head = kids[0] === undefined ? '' : getText(kids[0])
    // An assignment is read by its name, the value aside; any other word is
    // a flag or a NAME[=VALUE] the builtin parses at run time.
    const words = kids.slice(1).map((k): Word => {
      if (k.type === NodeType.VARIABLE_ASSIGNMENT) {
        const name = `${k.children[0] === undefined ? '' : getText(k.children[0])}=`
        return { raw: name, text: name }
      }
      if (k.type === NodeType.VARIABLE_NAME) return { raw: getText(k), text: getText(k) }
      return readWord(k, null)
    })
    return declared(head, words, names)
  }
  if (node.type !== NodeType.COMMAND) return null
  let words = wordsOf(node, null)
  while (words[0] !== undefined && ['command', 'builtin'].includes(wordValue(words[0]))) {
    words = words.slice(1)
    while (words[0] !== undefined) {
      const option = wordValue(words[0])
      if (!option.startsWith('-') || option === '-') break
      words = words.slice(1)
      if (option === '--') break
      // `command -v`/`-V` only looks names up.
      if (option.includes('v') || option.includes('V')) return null
    }
  }
  if (words[0] === undefined) return null
  const head = wordValue(words[0])
  if (DECLARES.has(head)) return declared(head, words.slice(1), names)
  let targets: Word[]
  if (head === 'printf') {
    targets = printfTarget(words.slice(1))
  } else if (STORES.has(head)) {
    targets = stored(head, words.slice(1))
  } else {
    return null
  }
  for (const word of targets) {
    if (word.text === null) return head
    const name = word.text.split('[', 1)[0] ?? ''
    if (names.has(name)) return name
  }
  return null
}

/**
 * The variable `printf -v` stores into, read off its options before the
 * format; none when it prints.
 */
function printfTarget(args: readonly Word[]): Word[] {
  for (let at = 0; at < args.length; at++) {
    const word = args[at]
    if (word === undefined) break
    // The run may expand an unknown word to an option, `-v NAME` among them.
    if (word.text === null) return [word]
    const value = wordValue(word)
    if (!value.startsWith('-') || value === '-' || value === '--') return []
    if (value === '-v') return args.slice(at + 1, at + 2)
    if (value.startsWith('-v')) {
      const rest = value.slice(2)
      return [{ raw: rest, text: rest }]
    }
  }
  return []
}

/**
 * The words a storing builtin stores into: `read`'s operands and its `-a`
 * array, `mapfile`'s array, `getopts`'s name after its optstring; an option's
 * value is no target.
 */
function stored(head: string, args: readonly Word[]): Word[] {
  const valued = STORES.get(head) ?? ''
  const targets: Word[] = []
  let i = 0
  while (i < args.length) {
    const word = args[i]
    if (word === undefined) break
    const value = wordValue(word)
    if (!value.startsWith('-') || value === '-') break
    i += 1
    // The run may expand it to options that store into anything.
    if (word.text === null) return [word]
    if (value === '--') break
    for (let at = 1; at < value.length; at++) {
      if (!valued.includes(value[at] ?? '')) continue
      const rest = value.slice(at + 1)
      let given: Word | null = null
      if (rest !== '') {
        given = { raw: rest, text: rest }
      } else {
        given = args[i] ?? null
        i += 1
      }
      if (value[at] === 'a' && given !== null) targets.push(given)
      break
    }
  }
  let operands = args.slice(i)
  if (head === 'getopts') operands = operands.slice(1, 2)
  else if (head !== 'read') operands = operands.slice(0, 1)
  return [...targets, ...operands]
}
