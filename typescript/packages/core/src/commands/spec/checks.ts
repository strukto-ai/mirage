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

import { compareCodePoints } from '../../utils/sort.ts'
import { BUILTIN_SPECS } from './builtins.ts'
import { type CompiledSpec, argumentDest } from './compile.ts'
import { FLOAT_VALUE, INT_VALUE, WORD_CHOICE_OPTIONS } from './constants.ts'
import type { Argument, CommandSpec, ParsedFlagValue } from './types.ts'
import { type WordChoices, matchWord, valueClasses } from './word_choice.ts'

/**
 * The builtin `Argument` objects whose choices are word choices.
 *
 * WORD_CHOICE_OPTIONS names them as "<command> <spelling>" because that
 * is how the measurement reads; this resolves each entry to the one object
 * the builtin spec declares, so `wordChoiceDests` can test `===` rather than
 * compare strings. An entry naming no option is a rotted table and throws
 * here, at module load. `_word_choice_arguments` in checks.py is the twin.
 */
function wordChoiceArguments(): readonly Argument[] {
  const found: Argument[] = []
  for (const key of [...WORD_CHOICE_OPTIONS].sort(compareCodePoints)) {
    const sep = key.indexOf(' ')
    const name = key.slice(0, sep)
    const spelling = key.slice(sep + 1)
    const options = (BUILTIN_SPECS[name]?.arguments ?? []).filter(
      (o) => (o.names.find((name) => name.startsWith('--')) ?? o.names[0]) === spelling,
    )
    if (options.length === 0) {
      throw new Error(
        `WORD_CHOICE_OPTIONS names ${name} ${spelling}, which that spec does not declare`,
      )
    }
    for (const item of options) found.push(item)
  }
  return found
}

const WORD_CHOICE_ARGUMENTS = wordChoiceArguments()

/**
 * Which of this spec's choice sets GNU matches as word choices.
 *
 * Decided by `Argument` identity, not by the command's name: a mount may
 * register its own `tee` (commands/registry.ts), and a name is not an
 * identity. Identity is also the only signal that survives registration,
 * which parses an enriched COPY of the spec (config.ts appends
 * --help/--version, once per backend), while every declared Argument stays the
 * same object.
 *
 * Read off the spec rather than kept on its CompiledSpec, as
 * `word_choice_dests` in checks.py reads it: the tables describe the
 * grammar, and whether a choice set is tee's is a fact about which Argument
 * objects the spec holds.
 */
export function wordChoiceDests(spec: CommandSpec): ReadonlySet<string> {
  const dests = new Set<string>()
  for (const o of spec.arguments) {
    if (o.choices.length === 0) continue
    if (WORD_CHOICE_ARGUMENTS.some((table) => table === o)) dests.add(argumentDest(o))
  }
  return dests
}

// The values the per-value checks refused, in the order read. `kinds` is
// the scan's shared `optionErrorKinds` tape: every refusal also drops its
// tag (`int`, `float`, `value`) there, beside the scan's own tags, so the
// reporter can tell which list holds the FIRST refusal on the line, the
// one GNU stops at. `tape` is the flags' occurrence tape and `at` how many
// entries it held when each refusal was made.
export class Refusals {
  readonly at: number[] = []
  readonly ints: [string, string][] = []
  readonly floats: [string, string][] = []
  readonly values: [string, string, WordChoices][] = []
  readonly ambiguousValues: [string, string, WordChoices][] = []

  constructor(
    readonly kinds: string[],
    readonly tape: readonly [string, ParsedFlagValue][],
  ) {}

  // Tag one refusal and keep how far the tape got.
  refuse(kind: string): void {
    this.at.push(this.tape.length)
    this.kinds.push(kind)
  }
}

// Run one value through its dest's int, float and choices checks. Int-typed
// values are refused before choices, argparse's order (type conversion runs
// before the choices test), and one value is refused once: a non-numeric
// value on an int option that also declares choices reports the conversion
// failure, not the choice list.
//
// A declared `choices` set compares the WHOLE word, argparse's rule, unless
// the option declaring it is one of the word-choice tables the
// parser owns, in which case an unambiguous prefix resolves to its
// candidate. The returned word is what the caller stores, so a command reads
// `none` where the line typed `non` and never learns the difference. Which
// sets those are was settled by `compileSpec`, by `Argument` identity rather
// than by the command's name, so a registered command that borrows the name
// `tee` still compares the whole word. `check_value` in checks.py is the
// twin.
export function checkValue(
  refusals: Refusals,
  cs: CompiledSpec,
  wordChoiceDestSet: ReadonlySet<string>,
  dest: string,
  value: string,
): string {
  if (cs.intDests.has(dest) && !INT_VALUE.test(value)) {
    refusals.ints.push([dest, value])
    refusals.refuse('int')
    return value
  }
  if (cs.floatDests.has(dest) && !FLOAT_VALUE.test(value)) {
    refusals.floats.push([dest, value])
    refusals.refuse('float')
    return value
  }
  const allowed = cs.choicesByDest.get(dest)
  if (allowed === undefined) return value
  if (wordChoiceDestSet.has(dest)) {
    const match = matchWord(value, allowed)
    if (match.matched) return match.word
    if (match.kind === 'ambiguous') {
      refusals.ambiguousValues.push([dest, value, allowed])
      refusals.refuse('ambiguous_value')
      return value
    }
    refusals.values.push([dest, value, allowed])
    refusals.refuse('value')
    return value
  }
  for (const group of valueClasses(allowed)) {
    if (group.includes(value)) return group[0] ?? value
  }
  refusals.values.push([dest, value, allowed])
  refusals.refuse('value')
  return value
}
