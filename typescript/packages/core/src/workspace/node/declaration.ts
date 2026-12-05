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

import { shellVoice } from '../../shell/voice.ts'
import { callerSignal, sessionAccess, type RedirectResult } from '../../context/session_context.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import type { CallStack } from '../../shell/call_stack.ts'
import { REDIRECT_NODE_TYPES, getDeclarationKeyword, getText } from '../../shell/helpers.ts'
import type { ParseScope } from '../../shell/parse/scope.ts'
import { NodeType as NT, type TSNodeLike } from '../../shell/types.ts'
import { VarAttr } from '../../shell/variable.ts'
import { traceArray, traceCommand } from '../../shell/xtrace.ts'
import { wordText, type PathSpec } from '../../types.ts'
import { concat } from '../../utils/bytes.ts'
import { hasGlob, unmarkGlobs } from '../../utils/glob_walk.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import type { EvaluationContext } from '../evaluation.ts'
import { VISIBLE_SCOPE_BUILTINS } from '../executor/builtins/declare/constants.ts'
import { declared as declaredOn, markNames } from '../executor/builtins/declare/declare.ts'
import type { DeclarationOperand } from '../executor/builtins/declare/types.ts'
import { flagHelp } from '../executor/builtins/help/index.ts'
import { handleDeclareFunctions } from '../executor/builtins/index.ts'
import { builtinUsage, fail } from '../executor/builtins/shared.ts'
import { classifyWord } from '../expand/classify/index.ts'
import { globOptions, resolveGlobs } from '../expand/globs.ts'
import { expandNode } from '../expand/node.ts'
import { expandWords } from '../expand/parts.ts'
import type { ExecuteFn } from '../expand/types.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import type { MountRegistry } from '../mount/registry.ts'
import { prefixTemporaries } from '../session/state.ts'
import type { ExpandedWords } from './types.ts'
import { expandArrayItems } from './assignment.ts'

// Every letter GNU's `declare` accepts, so a typo refuses with the usage
// line instead of being silently dropped. `-a`/`-A` are kinds, not
// attributes, and are handled by the array branch; `-p`/`-f`/`-F`/`-g`
// /`-I` are modes the handlers read. `-n` stores the reference and every
// reader and writer resolves through it (`deref` in `session/state`).
const DECLARE_LETTERS: ReadonlySet<string> = new Set('aAfFgiIlnprtux')

/**
 * The refusal a `declare` family option cluster earns, if any.
 *
 * An unknown letter is GNU's `invalid option` plus the usage line, exit
 * 2, and it wins over every other check because bash refuses the
 * cluster before it looks at a single operand.
 */
function declareOptionRefusal(
  cmd: string,
  flagChars: ReadonlySet<string>,
  plusChars: ReadonlySet<string>,
): RedirectResult | null {
  const bad = [...flagChars, ...plusChars]
    .sort(compareCodePoints)
    .find((c) => !DECLARE_LETTERS.has(c))
  if (bad === undefined) return null
  const sign = flagChars.has(bad) ? '-' : '+'
  return fail(cmd, `${shellVoice()}${cmd}: ${sign}${bad}: invalid option\n${builtinUsage(cmd)}`, 2)
}

/**
 * The words the fields of an operand that is no assignment come to once
 * their patterns are matched.
 *
 * bash expands such an operand as it does any command's word, so it splits
 * and globs: `export $names` marks each name, `export $(cat .env)` each
 * assignment and `export "$@"` each parameter. An unquoted expansion that
 * comes back empty is no word at all (`export $UNSET` is a bare `export`
 * and prints the listing), while a quoted one is the empty operand the
 * builtin refuses. `fields` are the operand's expanded fields, each still
 * knowing its quoting. Mirrors Python's _matched.
 */
async function matched(
  fields: readonly string[],
  context: EvaluationContext,
  registry: MountRegistry,
  namespace: Namespace,
): Promise<string[]> {
  const session = context.session
  // The session's own extglob setting says what a pattern is: the ambient
  // one may be another session's where two overlap.
  const access = sessionAccess(session)
  if (!fields.some((field) => hasGlob(field, access))) {
    return fields.map((field) => unmarkGlobs(field))
  }
  // One word can expand to a million, so classifying them yields.
  const budget = new YieldBudget(callerSignal(context))
  const classified: (string | PathSpec)[] = []
  for (const field of fields) {
    classified.push(classifyWord(field, registry, session.cwd, access))
    await budget.run()
  }
  const resolved = await resolveGlobs(
    classified,
    registry,
    session.shellOptions.noglob === true,
    namespace.sessionLinks(session),
    globOptions(session),
  )
  return resolved.map((item) => wordText(item))
}

/**
 * `unset`'s words after its keyword, expanded and matched as any command's
 * are: `unset $names` unsets each name. Mirrors Python's unset_words.
 */
export async function unsetWords(
  node: TSNodeLike,
  context: EvaluationContext,
  executeFn: ExecuteFn,
  registry: MountRegistry,
  namespace: Namespace,
  callStack: CallStack | null,
): Promise<string[]> {
  const words = node.children.filter((c) => !REDIRECT_NODE_TYPES.has(c.type))
  const fields = await expandWords(words.slice(1), context, executeFn, callStack)
  return matched(fields, context, registry, namespace)
}

/**
 * Execute one declaration statement (export/local/declare/readonly).
 *
 * The executor only reads the operands: it expands them and sorts out the
 * option letters, keeping the words and the staged array literals in the
 * order typed, then hands them to the builtin handler that owns the
 * keyword, which marks each operand with the attribute letters (`-x`,
 * `-i`, `-l`) at its place, so `declare -rx X=1` keeps both marks.
 */
export async function executeDeclaration(
  node: TSNodeLike,
  context: EvaluationContext,
  executeFn: ExecuteFn,
  registry: MountRegistry,
  namespace: Namespace,
  callStack: CallStack | null,
  parser?: ParseScope,
  expandedWords?: ExpandedWords,
): Promise<RedirectResult> {
  const session = context.session
  const keyword = getDeclarationKeyword(node)
  // Array literals are staged, not stored: `readonly -a a=(y)` on an
  // already-readonly name has to fail with the old value intact. They keep
  // their place among the words, since bash marks each name in the order
  // typed.
  const operands: DeclarationOperand[] = []
  // Option words are kept verbatim, in order, so `--` survives as an
  // end-of-options marker and the handlers can name the *first* bad option
  // letter the way bash does.
  const flagWords: string[] = []
  const flagChars = new Set<string>()
  const plusChars = new Set<string>()
  let optsDone = false
  const traced: string[] = []
  // bash expands every word of the statement, in the order typed, before it
  // matches one file name: `export p* "${GLOBIGNORE:=*}"` matches `p*` under
  // the GLOBIGNORE its second word set. An array literal's items expand and
  // match at their own place. An ordinary operand waits here as its fields,
  // a list, beside the assignments.
  const expansions: (DeclarationOperand | string[])[] = []
  for (const child of node.namedChildren) {
    if (child.type === NT.VARIABLE_ASSIGNMENT) {
      const valNodes = child.namedChildren.filter((c) => c.type !== NT.VARIABLE_NAME)
      const firstVal = valNodes[0]
      if (firstVal?.type === NT.ARRAY) {
        const text = getText(child)
        const eq = text.indexOf('=')
        const key = eq >= 0 ? text.slice(0, eq) : text
        const append = key.endsWith('+')
        expansions.push({
          name: append ? key.slice(0, -1) : key,
          append,
          items: await expandArrayItems(
            firstVal,
            context,
            executeFn,
            registry,
            namespace,
            callStack,
          ),
        })
        continue
      }
      expansions.push(await expandNode(child, context, executeFn, callStack))
      continue
    }
    // A redirect typed among the operands is the statement's.
    if (REDIRECT_NODE_TYPES.has(child.type)) continue
    // Every other operand is an ordinary word: a bare `readonly NAME`
    // parses as a variable_name, a quoted assignment (`export 'FOO=bar'`)
    // as a string, and an expansion or a substitution may come to several
    // words or to none.
    expansions.push(await expandWords([child], context, executeFn, callStack))
  }
  for (const expansion of expansions) {
    if (typeof expansion === 'string') {
      operands.push(expansion)
      traced.push(expansion)
      continue
    }
    if (!Array.isArray(expansion)) {
      operands.push(expansion)
      traced.push(expansion.name)
      continue
    }
    for (const expanded of await matched(expansion, context, registry, namespace)) {
      traced.push(expanded)
      // bash reads options up to `--` or the first operand, so
      // `export x=1 -p` refuses `-p` as a name.
      const options = !optsDone && operands.length === 0
      if (options && expanded.startsWith('-') && expanded.length > 1) {
        flagWords.push(expanded)
        if (expanded === '--') optsDone = true
        else for (const ch of expanded.slice(1)) flagChars.add(ch)
      } else if (
        options &&
        expanded.startsWith('+') &&
        expanded.length > 1 &&
        !VISIBLE_SCOPE_BUILTINS.has(keyword)
      ) {
        // `+attr` turns an attribute off. Only the declare family
        // reads it: `export +x` and `readonly +r` are `not a valid
        // identifier` in GNU, so for those two the word falls through
        // as an operand and refuses there.
        for (const ch of expanded.slice(1)) plusChars.add(ch)
      } else {
        operands.push(expanded)
      }
    }
  }
  const cmdWord = keyword === NT.LOCAL ? 'local' : keyword
  const words = operands.filter((operand) => typeof operand === 'string')
  if (expandedWords !== undefined) expandedWords.words = [cmdWord, ...traced]
  if (session.shellOptions.xtrace === true) {
    // Traced once expanded, before the builtin runs and outside its
    // redirects: each array operand, then the command naming them.
    const staged = operands.filter((op) => typeof op !== 'string')
    context.frame.diagnostics.push(
      concat([
        ...staged.map((op) => traceArray(op.name, op.items, op.append)),
        traceCommand([cmdWord, ...traced]),
      ]),
    )
  }
  if (traced[0] === '--help') {
    // bash answers `--help` as the first word with the builtin's help,
    // before it reads a single option.
    const answered = flagHelp(cmdWord)
    if (answered !== null) return answered
  }
  if (VISIBLE_SCOPE_BUILTINS.has(keyword)) {
    // Array literals travel as data: the handler stores them through
    // the session view and owns both refusal voices, so the executor
    // only expands and stages. The flags pass through so -p, the bare
    // listing and bad options work.
    const attr = keyword === 'readonly' ? VarAttr.Readonly : VarAttr.Export
    return await markNames([...flagWords, ...operands], context, executeFn, callStack, attr, parser)
  }
  const refused = declareOptionRefusal(cmdWord, flagChars, plusChars)
  if (refused !== null) return refused
  if (flagChars.has('f') || flagChars.has('F')) {
    // `-f`/`-F` select functions, not variables: `-rf` freezes, `-xf`
    // exports, `-f NAME` prints the body, `-F NAME` prints the name, and
    // a missing name is exit 1 without a word.
    return handleDeclareFunctions(cmdWord, session, flagChars, words, plusChars, parser)
  }
  const temporaries = prefixTemporaries(session)
  return declaredOn(
    cmdWord,
    (shell) =>
      shell.declare(
        cmdWord,
        [...flagChars].sort(compareCodePoints).join(''),
        [...plusChars].sort(compareCodePoints).join(''),
        operands,
        temporaries,
        true,
      ),
    context,
    executeFn,
    callStack,
  )
}
