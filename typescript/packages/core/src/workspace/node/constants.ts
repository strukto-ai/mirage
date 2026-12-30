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

import { NodeType } from '../../shell/types.ts'
import { Outcome } from '../../policy/types.ts'

// Why the gate refuses, under a rule, a command that runs lines it cannot
// see into: a sourced file, a script, a bash option mirage does not read.
export const UNREADABLE_LINES = 'runs lines the gate cannot read'

// Variables a whole line's shell expands or sources on its own.
export const HOOK_VARS: ReadonlySet<string> = new Set([
  'PS4',
  'BASH_ENV',
  'BASH_CMDS',
  'BASH_ALIASES',
])

// A comparison's right side is a pattern the run renders in its matcher's
// dialect (quoted segments escaped, `=~`'s quotes kept apart), never the
// word a reader of the line holds.
export const PATTERN_OPS: ReadonlySet<string> = new Set(['=', '==', '!=', '=~'])

export const HOME_VAR: ReadonlySet<string> = new Set(['HOME'])
// Builtins that store into the variables they name, with their options that
// take a value.
export const STORES: ReadonlyMap<string, string> = new Map([
  ['read', 'adinNptu'],
  ['mapfile', 'dnOsuCc'],
  ['readarray', 'dnOsuCc'],
  ['getopts', ''],
])
// The declarations whose `-n` makes a nameref (`export -n` unexports).
export const NAMEREFS: ReadonlySet<string> = new Set(['declare', 'typeset', 'local'])
export const DECLARES: ReadonlySet<string> = new Set([...NAMEREFS, 'export', 'readonly'])

/**
 * Commands that move the shell's cwd where the walk cannot follow: a line
 * run in this shell, and the directory stack.
 */
export const CWD_MOVERS: ReadonlySet<string> = new Set(['eval', '.', 'source', 'pushd', 'popd'])

/**
 * Words after which a function the line defined may no longer be one, or
 * that run text in this shell the walk does not read as the line's:
 * `unset`, a line run in this shell, a trap's action.
 */
export const FUNCTION_DROPPERS: ReadonlySet<string> = new Set([
  'unset',
  'eval',
  '.',
  'source',
  'trap',
])

/** The nodes a word is spelled with, quoted or not. */
export const WORD_TYPES: ReadonlySet<string> = new Set([
  NodeType.WORD,
  NodeType.CONCATENATION,
  NodeType.STRING,
  NodeType.RAW_STRING,
  NodeType.ANSI_C_STRING,
  NodeType.TRANSLATED_STRING,
])

/**
 * How many other places a line may stand in before the walk calls its cwd
 * lost: each relative `cd` doubles them.
 */
export const PLACES_LIMIT = 8

/**
 * How the explanation tree names a parse node that shapes a line; a node
 * not here (a redirected or negated statement) is read through. Mirrors
 * the Python SHAPES.
 */
export const SHAPES: ReadonlyMap<string, string> = new Map([
  [NodeType.LIST, 'list'],
  [NodeType.PIPELINE, 'pipeline'],
  [NodeType.SUBSHELL, 'subshell'],
  [NodeType.COMPOUND_STATEMENT, 'group'],
  [NodeType.IF_STATEMENT, 'group'],
  [NodeType.FOR_STATEMENT, 'group'],
  [NodeType.WHILE_STATEMENT, 'group'],
  [NodeType.CASE_STATEMENT, 'group'],
  [NodeType.FUNCTION_DEFINITION, 'group'],
])

/** How strict an outcome is, for a line's summary: the strictest part of the line speaks for it. Mirrors the Python STRICTNESS. */
export const STRICTNESS: ReadonlyMap<Outcome, number> = new Map([
  [Outcome.ALLOW, 0],
  [Outcome.ASK, 1],
  [Outcome.DENY, 2],
])

/** Nodes a list of statements holds that run nothing. Mirrors the Python INERT. */
export const INERT: ReadonlySet<string> = new Set(['comment', 'heredoc_body'])

/**
 * The nodes the shell may open a redirect for that no command owns
 * (`openedBy`): a bare redirect, the statements a redirect binds to whole,
 * and an assignment. Mirrors the Python OPENERS.
 */
export const OPENERS: ReadonlySet<string> = new Set([
  NodeType.REDIRECTED_STATEMENT,
  NodeType.COMPOUND_STATEMENT,
  NodeType.SUBSHELL,
  NodeType.IF_STATEMENT,
  NodeType.WHILE_STATEMENT,
  NodeType.FOR_STATEMENT,
  NodeType.C_STYLE_FOR_STATEMENT,
  NodeType.CASE_STATEMENT,
  NodeType.VARIABLE_ASSIGNMENT,
  NodeType.VARIABLE_ASSIGNMENTS,
  NodeType.DECLARATION_COMMAND,
  NodeType.UNSET_COMMAND,
])

/** The redirects a redirected statement carries after its body. Mirrors the Python REDIRECT_TYPES. */
export const REDIRECT_TYPES: ReadonlySet<string> = new Set([
  NodeType.FILE_REDIRECT,
  NodeType.HEREDOC_REDIRECT,
  NodeType.HERESTRING_REDIRECT,
])
