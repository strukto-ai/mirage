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

export const NodeType = Object.freeze({
  TIMED_STATEMENT: 'timed_statement',
  COMMAND: 'command',
  PIPELINE: 'pipeline',
  LIST: 'list',
  REDIRECTED_STATEMENT: 'redirected_statement',
  SUBSHELL: 'subshell',
  IF_STATEMENT: 'if_statement',
  FOR_STATEMENT: 'for_statement',
  WHILE_STATEMENT: 'while_statement',
  CASE_STATEMENT: 'case_statement',
  CASE_ITEM: 'case_item',
  FUNCTION_DEFINITION: 'function_definition',
  DECLARATION_COMMAND: 'declaration_command',
  UNSET_COMMAND: 'unset_command',
  TEST_COMMAND: 'test_command',
  COMPOUND_STATEMENT: 'compound_statement',
  NEGATED_COMMAND: 'negated_command',
  VARIABLE_ASSIGNMENT: 'variable_assignment',
  VARIABLE_ASSIGNMENTS: 'variable_assignments',
  SELECT: 'select',
  UNTIL: 'until',
  EXPORT: 'export',
  LOCAL: 'local',
  WORD: 'word',
  NUMBER: 'number',
  COMMAND_NAME: 'command_name',
  VARIABLE_NAME: 'variable_name',
  SIMPLE_EXPANSION: 'simple_expansion',
  EXPANSION: 'expansion',
  SUBSCRIPT: 'subscript',
  COMMAND_SUBSTITUTION: 'command_substitution',
  ARITHMETIC_EXPANSION: 'arithmetic_expansion',
  CONCATENATION: 'concatenation',
  STRING: 'string',
  STRING_CONTENT: 'string_content',
  RAW_STRING: 'raw_string',
  ANSI_C_STRING: 'ansi_c_string',
  TRANSLATED_STRING: 'translated_string',
  PROCESS_SUBSTITUTION: 'process_substitution',
  EXTGLOB_PATTERN: 'extglob_pattern',
  REGEX: 'regex',
  DO_GROUP: 'do_group',
  ELIF_CLAUSE: 'elif_clause',
  ELSE_CLAUSE: 'else_clause',
  FILE_REDIRECT: 'file_redirect',
  HEREDOC_REDIRECT: 'heredoc_redirect',
  HERESTRING_REDIRECT: 'herestring_redirect',
  FILE_DESCRIPTOR: 'file_descriptor',
  ARRAY: 'array',
  AND: '&&',
  OR: '||',
  SEMI: ';',
  BACKGROUND: '&',
  PIPE: '|',
  PIPE_STDERR: '|&',
  REDIRECT_OUT: '>',
  REDIRECT_CLOBBER: '>|',
  REDIRECT_APPEND: '>>',
  REDIRECT_IN: '<',
  REDIRECT_STDERR: '>&',
  REDIRECT_DUP_IN: '<&',
  REDIRECT_CLOSE_OUT: '>&-',
  REDIRECT_CLOSE_IN: '<&-',
  REDIRECT_READWRITE: '<>',
  REDIRECT_BOTH: '&>',
  REDIRECT_BOTH_APPEND: '&>>',
  DQUOTE: '"',
  IN: 'in',
  PROGRAM: 'program',
  BINARY_EXPRESSION: 'binary_expression',
  UNARY_EXPRESSION: 'unary_expression',
  NEGATION_EXPRESSION: 'negation_expression',
  PARENTHESIZED_EXPRESSION: 'parenthesized_expression',
  ARITH_OPEN: '((',
  ARITH_CLOSE: '))',
  C_STYLE_FOR_STATEMENT: 'c_style_for_statement',
  TEST_OPERATOR: 'test_operator',
  COMMENT: 'comment',
  ERROR: 'ERROR',
} as const)

export type NodeType = (typeof NodeType)[keyof typeof NodeType]

export interface OptionWord {
  // Shell options the word turns on or off, in the order written.
  settings: [string, boolean][]
  // Cluster letters that name no shell option. `set` refuses them;
  // shell startup reads its own startup letters out of them and refuses
  // the rest.
  other: string
  // Words the option took, 2 for the `-o NAME` form.
  consumed: number
}

export const RedirectKind = Object.freeze({
  STDOUT: 'stdout',
  STDERR: 'stderr',
  STDIN: 'stdin',
  READWRITE: 'readwrite',
  STDERR_TO_STDOUT: 'stderr_to_stdout',
  HEREDOC: 'heredoc',
  HERESTRING: 'herestring',
  // `N<&word` and `N>&word` before the word expands: a number duplicates and
  // `-` closes; `>&word` on descriptor 1 is bash's other spelling of
  // `&>word`, and any other word is AMBIGUOUS.
  DUP_INPUT: 'dup_input',
  DUP_OUTPUT: 'dup_output',
  // `N>&word` with a word that is neither a number nor `-` on a
  // descriptor other than 1: bash refuses it as `word: ambiguous redirect`
  // before the command runs, so the target is kept for the message and
  // nothing is opened.
  AMBIGUOUS: 'ambiguous',
  // A heredoc whose body failed to expand: bash fails the command with the
  // expansion's status and diagnostic and goes on with the line, so the
  // error is kept as the target and nothing is read.
  UNEXPANDED: 'unexpanded',
} as const)

export type RedirectKind = (typeof RedirectKind)[keyof typeof RedirectKind]

export class Redirect {
  readonly fd: number
  readonly target: unknown
  readonly targetNode: unknown
  readonly kind: RedirectKind
  readonly append: boolean
  readonly clobber: boolean
  // `N>&M-` or `N<&M-`, which closes descriptor M once N duplicates it.
  readonly move: boolean
  readonly expandVars: boolean
  /**
   * For a heredoc, where expanding its body fails (an index into the body and
   * the row the body starts on), bash reading what opens there only as it
   * expands it. Mirrors Python's `deferred`.
   */
  readonly deferred: Heredoc['deferred']

  constructor(
    init: Pick<Redirect, 'fd' | 'target'> &
      Partial<
        Pick<
          Redirect,
          'targetNode' | 'kind' | 'append' | 'clobber' | 'expandVars' | 'deferred' | 'move'
        >
      >,
  ) {
    this.fd = init.fd
    this.target = init.target
    this.targetNode = init.targetNode ?? null
    this.kind = init.kind ?? RedirectKind.STDOUT
    this.append = init.append ?? false
    this.clobber = init.clobber ?? false
    this.move = init.move ?? false
    this.expandVars = init.expandVars ?? true
    this.deferred = init.deferred ?? null
  }
}

/** A pipeline as bash reads it, whatever shape the parse gave it. */
export interface PipelineStages {
  // The stages in order, a leading `!` unwrapped.
  readonly commands: readonly TSNodeLike[]
  // Per stage, whether `|&` follows it.
  readonly stderrFlags: readonly boolean[]
  // Per stage, the redirects the parse hoisted off it, in source order;
  // empty for a stage that holds its own.
  readonly redirects: readonly (readonly Redirect[])[]
  // A leading `!` negates the pipeline's status.
  readonly negated: boolean
  // The `left, op, right` of a list the parse pulled into the first
  // stage. Its left side runs first and its operator decides whether the
  // pipeline runs at all; its right operand is where the pipeline starts
  // and stands for it in the connection.
  readonly lead: readonly [TSNodeLike, string | null, TSNodeLike] | null
}

// Shell builtin command names: commands that don't touch the
// filesystem, handled by the executor and never dispatched to a mount.
// Listed by tier and group; BUILTIN_GROUP below is the source of truth.
/**
 * Which way a process substitution carries bytes. `<(cmd)` is INPUT
 * (the inner command's stdout feeds our stdin), `>(cmd)` is OUTPUT
 * (our stdout feeds the inner command's stdin).
 */
export const ProcessSubDirection = {
  INPUT: 'input',
  OUTPUT: 'output',
} as const
export type ProcessSubDirection = (typeof ProcessSubDirection)[keyof typeof ProcessSubDirection]

export const ShellBuiltin = Object.freeze({
  // grammar: the shell's own language
  // -- working directory
  PWD: 'pwd',
  CD: 'cd',
  // -- variables and positional parameters
  EXPORT: 'export',
  UNSET: 'unset',
  LOCAL: 'local',
  // declare / typeset / readonly are parser-owned (the declaration node
  // runs them, they never reach the executor's table); rows here so
  // `type` reports them and the tiers file them as grammar.
  DECLARE: 'declare',
  TYPESET: 'typeset',
  READONLY: 'readonly',
  SET: 'set',
  READ: 'read',
  MAPFILE: 'mapfile',
  READARRAY: 'readarray',
  SHIFT: 'shift',
  GETOPTS: 'getopts',
  LET: 'let',
  // -- shell state
  TRAP: 'trap',
  SHOPT: 'shopt',
  UMASK: 'umask',
  ALIAS: 'alias',
  UNALIAS: 'unalias',
  EXEC: 'exec',
  // -- conditions
  TEST: 'test',
  BRACKET: '[',
  DOUBLE_BRACKET: '[[',
  // -- output
  ECHO: 'echo',
  PRINTF: 'printf',
  // -- running lines
  SOURCE: 'source',
  DOT: '.',
  EVAL: 'eval',
  COMMAND: 'command',
  BUILTIN: 'builtin',
  // -- name lookup
  TYPE: 'type',
  WHICH: 'which',
  HELP: 'help',
  HASH: 'hash',
  // -- status and control flow
  TRUE: 'true',
  FALSE: 'false',
  COLON: ':',
  BREAK: 'break',
  CONTINUE: 'continue',
  RETURN: 'return',
  EXIT: 'exit',
  // tools: programs the line invokes
  // -- environment and identity
  PRINTENV: 'printenv',
  ENV: 'env',
  WHOAMI: 'whoami',
  // -- manuals and history
  MAN: 'man',
  HISTORY: 'history',
  // -- job control
  WAIT: 'wait',
  KILL: 'kill',
  JOBS: 'jobs',
  DISOWN: 'disown',
  PS: 'ps',
  PGREP: 'pgrep',
  PKILL: 'pkill',
  PIDOF: 'pidof',
  KILLALL: 'killall',
  FREE: 'free',
  UPTIME: 'uptime',
  TOP: 'top',
  // -- clock
  SLEEP: 'sleep',
  // -- nested shells
  BASH: 'bash',
  SH: 'sh',
  // -- interpreters
  PYTHON: 'python',
  PYTHON3: 'python3',
  NODE: 'node',
  JS: 'js',
  // -- command runners
  XARGS: 'xargs',
  TIMEOUT: 'timeout',
} as const)

export type ShellBuiltin = (typeof ShellBuiltin)[keyof typeof ShellBuiltin]

// Which of two things a shell builtin is, as taxonomy. GRAMMAR is the
// shell's own language: it moves session state, control flow, or the
// line's own streams, and never reaches a backend except through the op
// dispatcher. TOOL is a program the line invokes that a real system
// ships as a separate binary, or that reaches beyond the session (an
// interpreter, the job table, the history recording). The permission
// layer reads no tier: every builtin is a subject of a command
// allowlist exactly like an installed command, and both tiers are
// deniable by name.
export const BuiltinTier = Object.freeze({
  GRAMMAR: 'grammar',
  TOOL: 'tool',
} as const)

export type BuiltinTier = (typeof BuiltinTier)[keyof typeof BuiltinTier]

// The family a shell builtin belongs to, one level below the tier.
// Every group sits in exactly one tier (GROUP_TIER), so filing a word in
// a group also files its tier; BUILTIN_GROUP is the one row per word. A
// rule can name a group where it would otherwise have to spell out the
// words.
export const BuiltinGroup = Object.freeze({
  // grammar
  WORKING_DIRECTORY: 'working-directory',
  VARIABLES: 'variables',
  SHELL_STATE: 'shell-state',
  CONDITIONS: 'conditions',
  OUTPUT: 'output',
  RUNNING_LINES: 'running-lines',
  NAME_LOOKUP: 'name-lookup',
  CONTROL_FLOW: 'control-flow',
  // tools
  ENVIRONMENT: 'environment',
  MANUALS_AND_HISTORY: 'manuals-and-history',
  JOB_CONTROL: 'job-control',
  CLOCK: 'clock',
  NESTED_SHELLS: 'nested-shells',
  INTERPRETERS: 'interpreters',
  COMMAND_RUNNERS: 'command-runners',
} as const)

export type BuiltinGroup = (typeof BuiltinGroup)[keyof typeof BuiltinGroup]

/**
 * A heredoc the parser folded into its line as a `<` redirect from a
 * double-quoted word. `at` is where its `<` stands in the text the tree
 * reads; the other offsets are in the line as typed. Mirrors Python's
 * ShellHeredoc.
 */
export interface Heredoc {
  readonly at: number
  readonly operatorStart: number
  readonly wordEnd: number
  readonly bodyStart: number
  readonly end: number
  /** The delimiter word as typed. */
  readonly word: string
  /** The delimiter as bash reads it, quotes removed. */
  readonly delimiter: string
  /** The body as bash reads it. */
  readonly body: string
  /** A quoted delimiter: the body is not expanded. */
  readonly quoted: boolean
  /** `<<-`: its lines lose their leading tabs. */
  readonly dash: boolean
  /** Whether the delimiter line ended it, not the end of the input. */
  readonly terminated: boolean
  /**
   * Where expanding the body fails, bash reading what opens there only as it
   * expands the body: the index in `body` and the row the body starts on in
   * the line as typed; null when it does not.
   */
  readonly deferred: { readonly at: number; readonly row: number } | null
}

/**
 * The structural shape of a parsed syntax node, so consumers can walk a
 * parsed line without depending on the parser's binding. Mirrors the
 * Python side reading nodes through shell.types.
 */
export interface TSNodeLike {
  readonly heredoc?: Heredoc | undefined
  /** What bash warns of while it reads the tree's heredocs, each line led by `head` and its line, the input's first row being `first`, of those whose `<<` stands on its first `rows` rows (all when absent). */
  warnings?(head: string, first: number, rows?: number | null): string
  readonly sourceText?: string
  readonly inlined?: string | undefined
  /** Where each UTF-16 unit of the text the tree reads came from in the line as typed, then its end. Undefined means identity. */
  readonly offsets?: ArrayLike<number> | undefined
  /** Where bash refuses the tree's line, and the status. */
  readonly error?: {
    readonly index: number
    readonly status: number
  } | null
  /** bash's refusal of the tree's line as it prints it, each line led by `head` and its line, the input's first row being `first`, under a UTF-8 locale or not (`utf8`). */
  refusal?(head: string, first: number, utf8: boolean): string
  type: string
  text: string
  children: TSNodeLike[]
  namedChildren: TSNodeLike[]
  parent?: TSNodeLike | null
  /** The token after this node in its parent. */
  nextSibling?: TSNodeLike | null
  /** The token before this node in its parent. */
  previousSibling?: TSNodeLike | null
  isNamed?: boolean
  startIndex?: number
  endIndex?: number
  startPosition?: { row: number; column: number }
  endPosition?: { row: number; column: number }
  /**
   * Tree-node identity. The parser hands out a fresh wrapper per
   * lookup, so `===` cannot tell one node from a re-read of it; the
   * env-plane name walk uses this to skip an assignment's own target.
   */
  id?: number
  /** Field lookup (`variable_assignment.name`). */
  childForFieldName?(fieldName: string): TSNodeLike | null
  /**
   * Each node under this one, a `$( )` body bash reads again as it prints it,
   * by id: the line `$LINENO` numbers it by and the line it ends on, from 0.
   */
  rereadLines?(): ReadonlyMap<number, readonly [number, number]>
}

/**
 * One piece of a backtick region as the evaluator lexes it: a command a
 * pair encloses, or the literal text between two pairs. `text` is the
 * segment's text, a command's with its escapes resolved, as the nested
 * line parses it; `start` and `end` span its raw text in the region
 * (for a command, up to the closing backtick). Mirrors the Python
 * BacktickSegment.
 */
export interface BacktickSegment {
  readonly text: string
  readonly command: boolean
  readonly start: number
  readonly end: number
}

/** A plain command's head word with its argument words, each its literal
 * text or null where no static read spells it. Mirrors Python's
 * `Invocation`. */
export type Invocation = readonly [string | null, readonly (string | null)[]]

export interface ShellNode extends TSNodeLike {
  readonly id: number
  readonly isNamed: boolean
  readonly startIndex: number
  readonly endIndex: number
  readonly startPosition: { row: number; column: number }
  readonly endPosition: { row: number; column: number }
  readonly children: ShellNode[]
  readonly namedChildren: ShellNode[]
  readonly parent: ShellNode | null
  readonly previousSibling: ShellNode | null
  readonly nextSibling: ShellNode | null
  child(index: number): ShellNode | null
  childForFieldName(name: string): ShellNode | null
}

/** Alias ownership of a rewritten tree's parsed source, in UTF-16 units. */
export interface AliasExpansion {
  readonly root: number
  readonly owners: readonly ReadonlySet<string>[]
  readonly names: ReadonlySet<string>
}
