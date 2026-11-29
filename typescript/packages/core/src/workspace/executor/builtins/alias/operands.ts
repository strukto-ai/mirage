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
import type { TSNodeLike } from '../../../../shell/types.ts'

// A word bash reads as an assignment: a name, a subscript perhaps, then `=`
// or `+=`, all of it typed bare.
export const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/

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
  return parts.map((part, at) => at > 0 && ASSIGNMENT_RE.test(getText(part)))
}
