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

import { decodeText, encodeText } from '../../shell/bytes.ts'
import type { RawValue, ShellRecord, ShellSlot } from '../shell.ts'
import type { Item } from './codec.ts'
import { batch, closing, engine } from './engine.ts'
import { idSource } from './shell_module.ts'
import { ShellNode, type ShellTree } from './tree.ts'

/** A declaration operand: a word, or a staged array literal. */
export type DeclarationItem =
  | string
  | { readonly name: string; readonly append: boolean; readonly items: readonly string[] }

function operandItem(operand: DeclarationItem): Item {
  return typeof operand === 'string' ? operand : [operand.name, operand.append, [...operand.items]]
}

/** A request a running task waits on. */
export type Ask =
  | readonly [
      'substitute',
      Shell,
      string,
      ShellNode,
      readonly [number, number] | null,
      readonly string[] | null,
    ]
  | readonly ['process', Shell, ShellNode]
  | readonly ['subscript', Shell, string]
  | readonly [
      'run',
      Shell,
      number,
      boolean,
      boolean,
      number,
      readonly [number, readonly number[] | null] | null,
      boolean,
      readonly (string | Uint8Array)[],
      readonly ShellNode[],
      Uint8Array,
    ]
  | readonly ['admit', Shell, string, readonly string[], ShellNode | null]
  | readonly ['call', Shell, string, readonly string[], ShellNode | null]
  | readonly ['stream', Shell, string, readonly string[], ShellNode | null]
  | readonly ['filter', string, Uint8Array, boolean, Uint8Array]
  | readonly ['read']
  | readonly ['land', Shell, Uint8Array]
  | readonly ['pause', Shell]

/** How an operation ended: `['ok', value]` or a fault, and its diagnostics. */
export type Outcome = readonly [readonly Item[], (string | Uint8Array)[]]

/** The state around a line that the shell reads, as `Shell.frame` takes it. */
export interface ShellFrame {
  readonly positional: readonly string[]
  readonly calls: readonly (readonly string[])[]
  readonly status: number
  readonly pid: number
  readonly lastJob: number | null
  readonly argv0: string
  readonly options: ReadonlyMap<string, boolean>
  readonly shopts: ReadonlyMap<string, boolean>
  readonly envLimit: number | null
  readonly outside: number
  readonly pipeStatus: readonly number[]
  readonly functionNames: readonly string[] | null
  readonly callLines: readonly number[]
  readonly sourceFiles: readonly string[]
  readonly paren: boolean
  readonly memoryRoom: number | null
  readonly line: number
  readonly bashPid: number
  readonly voice: string
  readonly errTrap: boolean
  /** The names of the session's functions. */
  readonly functions: readonly string[]
  /** The time now and when the running shell started, in epoch microseconds; 0 for no clock. */
  readonly clock: number
  readonly started: number
}

const shells = new FinalizationRegistry<number>((handle) => {
  engine('shell', 'drop', [handle])
})
const tasks = new FinalizationRegistry<number>((handle) => {
  engine('task', 'drop', [handle])
})

function asRecord(item: Item): ShellRecord | null {
  return item === null ? null : (item as unknown as ShellRecord)
}

function stringsOf(items: Item): string[] {
  return items as string[]
}

/**
 * One session's shell: its variables, the positional parameters, the
 * special parameters and the options, held in mirage-rs. While a
 * `ShellTask` runs on it the shell is the task's, and any read of it throws
 * until the task finishes. Mirrors Python's mirage._rs.Shell.
 */
export class Shell {
  private closedInternal = false
  // The frame `frame` set, sent with the next request rather than in one of
  // its own.
  private framed: ShellFrame | null = null
  // The positional arrays the engine last took.
  private sent: Pick<ShellFrame, 'positional' | 'calls'> | null = null

  private constructor(readonly handle: number) {
    shells.register(this, handle, this)
  }

  /** A new shell; `ids` returns the id a fresh `$RANDOM` generator seeds from. */
  static create(ids: () => number): Shell {
    return new Shell(engine('shell', 'new', [idSource(ids)]) as number)
  }

  /** Split one `read` line into at most `slots` fields on `ifs`, 0 for every field. */
  static readFields(text: string, ifs: string, slots: number, raw: boolean): string[] {
    return stringsOf(engine('shell', 'read_fields', [text, ifs, slots, raw]))
  }

  /**
   * Whether a construct runs every one of a line's `statements` itself,
   * `functions` the session's definitions by name, its `set -o` options on in
   * `options`, and `errTrap` whether an ERR action is set.
   */
  static quick(
    statements: readonly ShellNode[],
    functions: Readonly<Record<string, string>>,
    options: Readonly<Record<string, boolean>>,
    errTrap: boolean,
  ): boolean {
    const first = statements[0]
    if (first === undefined) return false
    return engine('shell', 'quick', [
      first.tree.handle,
      statements.map((node) => node.index),
      Object.entries(functions),
      new Map(Object.entries(options)) as ReadonlyMap<Item, Item>,
      errTrap,
    ]) as boolean
  }

  /** A line as `read` takes it, backslashes processed unless `raw`. */
  static readText(text: string, raw: boolean): string {
    return engine('shell', 'read_text', [text, raw]) as string
  }

  /** The characters `piece` leaves once backslashes are processed, and whether a backslash ends it. */
  static readCounted(piece: string, escaped: boolean): readonly [number, boolean] {
    return engine('shell', 'read_counted', [piece, escaped]) as readonly [number, boolean]
  }

  /** The shell the engine made for a request, under `handle`. */
  static adopt(handle: number): Shell {
    return new Shell(handle)
  }

  /** Free the shell with the next request, rather than when it is collected. */
  close(): void {
    if (this.closedInternal) return
    this.closedInternal = true
    shells.unregister(this)
    closing.push(this.handle)
  }

  /** The engine took the shell back, so there is nothing left to free. */
  forget(): void {
    this.closedInternal = true
    shells.unregister(this)
  }

  /** Whether `close` freed the shell. */
  get closed(): boolean {
    return this.closedInternal
  }

  private call(op: string, ...args: Item[]): Item {
    const framed = this.framed
    if (framed === null) return engine('shell', op, [this.handle, ...args])
    this.framed = null
    const items = this.frameItems(framed)
    this.sent = null
    const answer = batch([
      ['shell', 'frame', this.handle, ...items],
      ['shell', op, this.handle, ...args],
    ])
    this.sent = { positional: framed.positional, calls: framed.calls }
    return answer
  }

  /** Send a frame still waiting for the next call, as a task takes this shell back. */
  flush(): void {
    const framed = this.framed
    if (framed === null) return
    this.framed = null
    const items = this.frameItems(framed)
    this.sent = null
    engine('shell', 'frame', [this.handle, ...items])
    this.sent = { positional: framed.positional, calls: framed.calls }
  }

  /**
   * A frame as the engine takes it, positional parameters it holds already
   * left out: the host replaces an array rather than change it.
   */
  private frameItems(frame: ShellFrame): Item[] {
    const sent = this.sent
    const sameCalls =
      sent !== null &&
      sent.calls.length === frame.calls.length &&
      sent.calls.every((call, i) => call === frame.calls[i])
    return [
      sent?.positional === frame.positional ? null : frame.positional,
      sameCalls ? null : frame.calls,
      frame.status,
      frame.pid,
      frame.lastJob,
      frame.argv0,
      frame.options as ReadonlyMap<Item, Item>,
      frame.shopts as ReadonlyMap<Item, Item>,
      frame.envLimit,
      frame.outside,
      frame.pipeStatus,
      frame.functionNames,
      frame.callLines,
      frame.sourceFiles,
      frame.paren,
      frame.memoryRoom,
      frame.line,
      frame.bashPid,
      frame.voice,
      frame.errTrap,
      frame.clock,
      frame.started,
      frame.functions,
    ]
  }

  /** Run a write on the shell at once: `[['ok', value] | fault, diagnostics]`. */
  private write(op: string, ...args: Item[]): Outcome {
    return this.call(op, ...args) as unknown as Outcome
  }

  /** Draw `$RANDOM`'s first seeds from `ids` from now on. */
  useIds(ids: () => number): void {
    this.call('use_ids', idSource(ids))
  }

  /** The raw record a name holds, references not followed, hidden or not. */
  get(name: string): ShellRecord | null {
    return asRecord(this.call('get', name))
  }

  /** The record a name stands for, references followed; null when unset or hidden. */
  visible(name: string): ShellRecord | null {
    return asRecord(this.call('visible', name))
  }

  /** Replace a name's record, or drop it with null, returning the one it replaced. */
  place(name: string, record: ShellRecord | null): ShellRecord | null {
    return asRecord(this.call('place', name, record as Item))
  }

  /** The names a reader lists for one kind of value, sorted: each a lookup finds. */
  visibleNames(kind: 'scalar' | 'indexed' | 'assoc'): string[] {
    return stringsOf(this.call('visible_names', kind))
  }

  /** What the value a name stands for is, references followed; null when unset or hidden. */
  kind(name: string): 'scalar' | 'indexed' | 'assoc' | null {
    return this.call('kind', name) as 'scalar' | 'indexed' | 'assoc' | null
  }

  /** An indexed array as `${a[@]}` reads it, `PIPESTATUS` and `FUNCNAME` from the frame. */
  indexed(name: string): ReadonlyMap<bigint, string> | null {
    return this.call('indexed', name) as ReadonlyMap<bigint, string> | null
  }

  names(): string[] {
    return stringsOf(this.call('names'))
  }

  /** Every record as `[name, record]`, in no order. */
  records(): (readonly [string, ShellRecord])[] {
    return this.call('records') as unknown as (readonly [string, ShellRecord])[]
  }

  get size(): number {
    return this.call('len') as number
  }

  has(name: string): boolean {
    return this.call('contains', name) as boolean
  }

  /** The bytes every record holds; while a task runs, what they held as it started. */
  held(): number {
    return this.call('held') as number
  }

  /**
   * Read `~` and `~name` against the session's user database: `home` while
   * `HOME` is unset, and each of `names` at its `homes` entry.
   */
  useHomes(home: string, names: readonly string[], homes: readonly string[]): void {
    this.call('use_homes', home, names, homes)
  }

  /** Hide the names a session's visibility lists, exactly or by glob. */
  hide(names: readonly string[], patterns: readonly string[]): void {
    this.call('hide', names, patterns)
  }

  hidden(name: string): boolean {
    return this.call('hidden', name) as boolean
  }

  namerefTarget(name: string): string | null {
    return this.call('nameref_target', name) as string | null
  }

  /** The variable a name stands for, references followed. */
  deref(name: string): string {
    return this.call('deref', name) as string
  }

  /**
   * A name as a diagnostic names it, under the shell's locale: as it is, or
   * `$'...'` when it does not show as it is.
   */
  shown(value: string): string {
    return this.call('shown', value) as string
  }

  /** Where a write to a name lands, references followed. */
  target(name: string): string {
    return this.call('target', name) as string
  }

  isReadonly(name: string, followRef: boolean): boolean {
    return this.call('is_readonly', name, followRef) as boolean
  }

  /** The `dotglob` setting the last write to GLOBIGNORE made, once; null for none. */
  takeDotglob(): boolean | null {
    return this.call('take_dotglob') as boolean | null
  }

  /** Whether a write landed on PATH since the last ask, once. */
  takePathWritten(): boolean {
    return this.call('take_path_written') as boolean
  }

  /** The stamp the records and the names hidden from them carry, fresh on every change. */
  stamp(): number {
    return Number(this.call('stamp'))
  }

  /** The exported scalars a child process inherits, hidden names left out. */
  exported(): (readonly [string, string])[] {
    return this.call('exported') as unknown as (readonly [string, string])[]
  }

  /** Write a value with no gate, as seeding a session does. */
  seed(name: string, value: RawValue, assoc = false): void {
    this.call('seed', name, value as Item, assoc)
  }

  /** Set or clear one attribute (its `declare` letter) with no gate. */
  setAttr(name: string, letter: string | null, on: boolean): void {
    this.call('set_attr', name, letter, on)
  }

  /**
   * Mark an array `declare -a` / `-A` just made as never assigned, which its
   * first write clears: bookkeeping, not a write.
   */
  unassigned(name: string): void {
    this.call('unassigned', name)
  }

  /**
   * Whether `name`'s record is one declared and never assigned, which a host
   * putting the record back marks again (`unassigned`).
   */
  isUnassigned(name: string): boolean {
    return this.call('is_unassigned', name) as boolean
  }

  /** The line `declare -p` prints for a name, `RANDOM` drawing; null for one unset or hidden. */
  declaration(name: string): string | null {
    return this.call('declaration', name) as string | null
  }

  /**
   * The lines a bare `declare -p` prints, sorted by name, narrowed by its option
   * `letters`, the running command's temporaries in `skip` left out.
   */
  listing(letters: string, skip: readonly string[]): string[] {
    return stringsOf(this.call('listing', letters, skip))
  }

  /**
   * The variable lines a bare `set` prints, sorted by name, the running
   * command's temporaries in `skip` left out.
   */
  assignments(skip: readonly string[]): string[] {
    return stringsOf(this.call('assignments', skip))
  }

  /** Open a function call's scope; the token closes it. */
  enter(): number | null {
    return this.call('enter') as number | null
  }

  leave(outer: number | null): void {
    this.call('leave', outer)
  }

  /**
   * Set the caller's record aside before a `local` shadows it; with `inherit`
   * (`local -I`) a `LINENO` or `BASHPID` stays special.
   */
  shadow(name: string, inherit: boolean): void {
    this.call('shadow', name, inherit)
  }

  /** Open a prefix assignment's scope around a function call. */
  openTemp(): number {
    return this.call('open_temp') as number
  }

  saveTemp(index: number, name: string): void {
    this.call('save_temp', index, name)
  }

  closeTemp(index: number): void {
    this.call('close_temp', index)
  }

  /** Let a prefix assignment's value outlive the call. */
  outliveCall(name: string): void {
    this.call('outlive_call', name)
  }

  inCallEnv(name: string): boolean {
    return this.call('in_call_env', name) as boolean
  }

  /** `declare -g`: the names reach global scope until `unreach`. */
  reachGlobal(names: readonly string[]): void {
    this.call('reach_global', names)
  }

  unreach(): void {
    this.call('unreach')
  }

  /** One `$RANDOM` read: the draw, null once RANDOM is not special, or a seed's error. */
  nextRandom(): number | null | readonly Item[] {
    return this.call('next_random') as number | null | readonly Item[]
  }

  /** Set the frame the next operation reads, sent along with it. */
  frame(frame: ShellFrame): void {
    this.framed = frame
  }

  /**
   * Whether this shell holds the records `other` holds, value for value: a host
   * keeps a fork of what it saved and saves again only once they part.
   */
  sameVars(other: Shell): boolean {
    return this.call('same_vars', other.handle) as boolean
  }

  /** The scalar an array conversion keeps as element 0, or a seed's error. */
  conversionScalar(name: string): string | null | readonly Item[] {
    return this.call('conversion_scalar', name) as string | null | readonly Item[]
  }

  /** A copy for a fork of the session: the same records, a fresh generator. */
  fork(): Shell {
    return new Shell(this.call('fork') as number)
  }

  /** A child shell's copy: the scopes too, `$RANDOM` starting anew. */
  subshell(): Shell {
    return new Shell(this.call('subshell') as number)
  }

  /** Expand `node` as `mode` says. */
  expand(node: ShellNode, mode: string): ShellTask {
    const [handle, step] = this.call('expand', node.tree.handle, node.index, mode) as readonly [
      number,
      Item,
    ]
    return new ShellTask(handle, step, node.tree)
  }

  /** Run a `declare`, `typeset` or `local` statement. */
  declare(
    cmd: string,
    flags: string,
    plus: string,
    operands: readonly DeclarationItem[],
    temporaries: readonly string[],
    subscripts: boolean,
  ): ShellTask {
    const [handle, step] = this.call(
      'declare',
      cmd,
      flags,
      plus,
      operands.map(operandItem),
      [...temporaries],
      subscripts,
    ) as readonly [number, Item]
    return new ShellTask(handle, step, null)
  }

  private static statementItems(
    lists: readonly (readonly (readonly [ShellNode, number])[] | null)[],
  ): Item {
    return lists.map((list) =>
      list === null ? null : list.map(([node, line]) => [node.index, line]),
    )
  }

  /** Run `if`: each branch the indexes of its test's list and its body's. */
  runIf(branches: readonly (readonly [number, number])[], otherwise: number): ShellTask {
    const [handle, step] = this.call(
      'run_if',
      branches.map(([test, body]) => [test, body]),
      otherwise,
    ) as readonly [number, Item]
    return new ShellTask(handle, step, null)
  }

  /** Run `while` or `until` over its two lists. */
  runWhile(
    test: number,
    body: number,
    until: boolean,
    statements: readonly (readonly (readonly [ShellNode, number])[] | null)[],
  ): ShellTask {
    const tree = statements.flatMap((list) => list ?? [])[0]?.[0].tree ?? null
    const [handle, step] = this.call(
      'run_while',
      test,
      body,
      until,
      tree?.handle ?? null,
      Shell.statementItems(statements),
    ) as readonly [number, Item]
    return new ShellTask(handle, step, tree)
  }

  /** Run `for` over words already expanded. */
  runFor(
    variable: string,
    values: readonly string[],
    head: string,
    body: number,
    statements: readonly (readonly (readonly [ShellNode, number])[] | null)[],
  ): ShellTask {
    const tree = statements.flatMap((list) => list ?? [])[0]?.[0].tree ?? null
    const [handle, step] = this.call(
      'run_for',
      variable,
      [...values],
      head,
      body,
      tree?.handle ?? null,
      Shell.statementItems(statements),
    ) as readonly [number, Item]
    return new ShellTask(handle, step, tree)
  }

  /** Run a C-style `for`: init, condition and update, null when empty. */
  runCFor(
    slots: readonly (ShellSlot | null)[],
    body: number,
    statements: readonly (readonly (readonly [ShellNode, number])[] | null)[],
  ): ShellTask {
    const tree =
      slots.flatMap((held) => held?.[0] ?? [])[0]?.tree ??
      statements.flatMap((list) => list ?? [])[0]?.[0].tree ??
      null
    const [handle, step] = this.call(
      'run_cfor',
      tree?.handle ?? null,
      slots.map((held) =>
        held === null ? null : [held[0].map((node) => node.index), held[1]?.index ?? null],
      ),
      body,
      Shell.statementItems(statements),
    ) as readonly [number, Item]
    return new ShellTask(handle, step, tree)
  }

  /** Run `case`: each arm its patterns, its body's list and its terminator. */
  runCase(
    word: string,
    arms: readonly (readonly [readonly ShellNode[], number, string])[],
  ): ShellTask {
    const tree = arms.flatMap(([patterns]) => patterns)[0]?.tree ?? null
    const [handle, step] = this.call(
      'run_case',
      tree?.handle ?? null,
      word,
      arms.map(([patterns, body, fall]) => [patterns.map((node) => node.index), body, fall]),
    ) as readonly [number, Item]
    return new ShellTask(handle, step, tree)
  }

  /** Run a line's statements once, in order. */
  runList(statements: readonly (readonly (readonly [ShellNode, number])[] | null)[]): ShellTask {
    const tree = statements.flatMap((list) => list ?? [])[0]?.[0].tree ?? null
    const [handle, step] = this.call(
      'run_list',
      tree?.handle ?? null,
      Shell.statementItems(statements),
    ) as readonly [number, Item]
    return new ShellTask(handle, step, tree)
  }

  /** Run `let`: each word one expression. */
  letWords(words: readonly string[]): ShellTask {
    const [handle, step] = this.call('let_words', [...words]) as readonly [number, Item]
    return new ShellTask(handle, step, null)
  }

  /** Run `unset` on one operand: `fn` when it names a function, `frozen` when that one is readonly. */
  unsetWord(letters: string, word: string, fn: boolean, frozen: boolean): ShellTask {
    const [handle, step] = this.call('unset_word', letters, word, fn, frozen) as readonly [
      number,
      Item,
    ]
    return new ShellTask(handle, step, null)
  }

  /**
   * Run `export` or `readonly` on variables, `attr` the letter it marks. With
   * `functions`, only store the literals of a `-f` line.
   */
  markNames(
    cmd: string,
    attr: string,
    on: boolean,
    flags: string,
    operands: readonly DeclarationItem[],
    temporaries: readonly string[],
    functions: boolean,
  ): ShellTask {
    const [handle, step] = this.call(
      'mark_names',
      cmd,
      attr,
      on,
      flags,
      operands.map(operandItem),
      [...temporaries],
      functions,
    ) as readonly [number, Item]
    return new ShellTask(handle, step, null)
  }

  /** Set a variable. */
  set(
    name: string,
    value: RawValue,
    options: {
      readonly assoc?: boolean
      readonly followRef?: boolean
      readonly assigned?: readonly (bigint | string)[] | null
      readonly added?: string | null
      readonly warns?: boolean
    } = {},
  ): Outcome {
    return this.write(
      'set',
      name,
      value as Item,
      options.assoc ?? false,
      options.followRef ?? true,
      options.assigned ?? null,
      options.added ?? null,
      options.warns ?? true,
    )
  }

  unset(name: string, options: { readonly followRef?: boolean } = {}): Outcome {
    return this.write('unset', name, options.followRef ?? true)
  }

  /** Set or clear an attribute; no letter declares the name only. */
  mark(
    name: string,
    letter: string | null,
    on: boolean,
    options: { readonly followRef?: boolean } = {},
  ): Outcome {
    return this.write('mark', name, letter, on, options.followRef ?? true)
  }

  /** A subscript that is a plain decimal, read without evaluating; null when `index` has to. */
  plainIndex(subscript: string): bigint | null {
    return this.call('plain_index', subscript) as bigint | null
  }

  /** Resolve an indexed array's subscript, what it assigns landed. */
  index(subscript: string): Outcome {
    return this.write('index', subscript)
  }

  /** Whether a `name` / `name[sub]` reference is set, as `test -v` asks; 1 or 0. */
  isSet(reference: string, options: { expanded?: boolean } = {}): Outcome {
    return this.write('is_set', reference, options.expanded ?? false)
  }

  /** Write one element, or a bare name: 0 landed, 1 hidden, 2 readonly, 3 no element. */
  element(
    name: string,
    subscript: string | null,
    value: string,
    options: { readonly append?: boolean; readonly warns?: boolean } = {},
  ): Outcome {
    return this.write(
      'element',
      name,
      subscript,
      value,
      options.append ?? false,
      options.warns ?? true,
    )
  }

  /** Append words at an indexed array's extent (`a+=(x y)`). */
  push(name: string, words: readonly string[]): Outcome {
    return this.write('push', name, words)
  }

  /**
   * Clear one element (`unset 'a[i]'`), or every one when `every`, a subscript
   * typed as `@` or `*`: 0 cleared, 3 no element, 4 not an array.
   */
  unsetElement(name: string, subscript: string, every = false): Outcome {
    return this.write('unset_element', name, subscript, every)
  }

  /**
   * Evaluate an arithmetic command or `let` operand, its writes landed;
   * `expand` for a `let` operand, whose subscripts expand first.
   */
  arith(text: string, expand = false): Outcome {
    return this.write('arith', text, expand)
  }

  /** Evaluate a value as an `-i` write coerces it; `added` is an integer `+=`'s text. */
  integer(text: string, added: string | null = null): Outcome {
    return this.write('integer', text, added)
  }
}

/**
 * An expansion running on a shell, driven by the host. Started, it has run to
 * its first request or its end: `step` returns the request it waits on, which
 * one `answer*` call answers, running it to the next, or null once it has
 * ended, when the shell is its owner's again and `finish` returns the result.
 * A long list of fields comes in slices: the first in `finish`, the rest from
 * `slice` while `more` says some are left. Mirrors Python's
 * mirage._rs.ShellTask.
 */
export class ShellTask {
  private asked: Ask | null = null
  private ended: Outcome | null = null
  private left = false
  // Whether the engine still holds the task: until it ends, or until its
  // last slice is taken.
  private held = true

  constructor(
    readonly handle: number,
    step: Item,
    private readonly tree: ShellTree | null,
  ) {
    tasks.register(this, handle, this)
    this.land(step)
  }

  private call(op: string, ...args: Item[]): Item {
    return engine('task', op, [this.handle, ...args])
  }

  private node(index: Item): ShellNode {
    if (this.tree === null) throw new Error('this task names no node')
    return new ShellNode(this.tree, index as number)
  }

  /** Keep where a run stopped: `['ask', request]` or `['done', result, said, more]`. */
  private land(step: Item): void {
    const stopped = step as readonly Item[]
    if (stopped[0] === 'ask') {
      this.asked = this.ask(stopped[1] as readonly Item[])
      return
    }
    this.asked = null
    this.ended = [stopped[1] as readonly Item[], stopped[2] as (string | Uint8Array)[]]
    this.left = stopped[3] === true
    if (!this.left) this.release()
  }

  private release(): void {
    if (!this.held) return
    this.held = false
    tasks.unregister(this)
  }

  /**
   * A span the engine counts in bytes of `node`'s text, in the code units
   * the host's strings count, as `segmentFrames` places a backtick pair.
   */
  private units(node: ShellNode, span: readonly [number, number]): readonly [number, number] {
    const bytes = encodeText(node.text)
    return [
      decodeText(bytes.subarray(0, span[0])).length,
      decodeText(bytes.subarray(0, span[1])).length,
    ]
  }

  private ask(asked: readonly Item[]): Ask {
    switch (asked[0]) {
      case 'substitute': {
        const node = this.node(asked[3] ?? null)
        const span = (asked[4] ?? null) as readonly [number, number] | null
        return [
          'substitute',
          Shell.adopt(asked[1] as number),
          asked[2] as string,
          node,
          span === null ? null : this.units(node, span),
          (asked[5] ?? null) as readonly string[] | null,
        ]
      }
      case 'process':
        return ['process', Shell.adopt(asked[1] as number), this.node(asked[2] ?? null)]
      case 'subscript':
        return ['subscript', Shell.adopt(asked[1] as number), asked[2] as string]
      case 'run':
        return [
          'run',
          Shell.adopt(asked[1] as number),
          asked[2] as number,
          asked[3] as boolean,
          asked[4] as boolean,
          asked[5] as number,
          (asked[6] ?? null) as readonly [number, readonly number[] | null] | null,
          asked[7] as boolean,
          asked[8] as readonly (string | Uint8Array)[],
          (asked[9] as readonly number[]).map((index) => this.node(index)),
          asked[10] as Uint8Array,
        ]
      case 'admit':
        return [
          'admit',
          Shell.adopt(asked[1] as number),
          asked[2] as string,
          asked[3] as readonly string[],
          (asked[4] ?? null) === null ? null : this.node(asked[4] ?? null),
        ]
      case 'call':
        return [
          'call',
          Shell.adopt(asked[1] as number),
          asked[2] as string,
          asked[3] as readonly string[],
          (asked[4] ?? null) === null ? null : this.node(asked[4] ?? null),
        ]
      case 'stream':
        return [
          'stream',
          Shell.adopt(asked[1] as number),
          asked[2] as string,
          asked[3] as readonly string[],
          (asked[4] ?? null) === null ? null : this.node(asked[4] ?? null),
        ]
      case 'filter':
        return [
          'filter',
          asked[1] as string,
          asked[2] as Uint8Array,
          asked[3] as boolean,
          asked[4] as Uint8Array,
        ]
      case 'read':
        return ['read']
      case 'land':
        return ['land', Shell.adopt(asked[1] as number), asked[2] as Uint8Array]
      default:
        return ['pause', Shell.adopt(asked[1] as number)]
    }
  }

  /** The request the operation waits on, null once it has ended. */
  step(): Ask | null {
    return this.asked
  }

  /**
   * How a command substitution ran; `clock` is the time it ended in epoch
   * microseconds (0 for no clock), which the words after it read.
   */
  answerSubstituted(stdout: Uint8Array, stderr: Uint8Array, status: number, clock = 0): void {
    this.land(this.call('answer_substituted', stdout, stderr, status, clock))
  }

  answerPath(path: string, pid: number | null = null): void {
    this.land(this.call('answer_path', path, pid))
  }

  /**
   * The text a subscript expanded to, null when the host failed, and the
   * shell the task lent it, which goes back to the task.
   */
  answerSubscript(text: string | null, shell: Shell): void {
    const handle = shell.handle
    shell.forget()
    this.land(this.call('answer_subscript', text, handle))
  }

  /** What a list did, and the shell the task moved, which goes back to it. */
  answerRan(shell: Shell, status: number, tag: string, levels: number, exiting: boolean): void {
    const handle = shell.handle
    shell.flush()
    shell.forget()
    this.land(this.call('answer_ran', handle, status, tag, levels, exiting))
  }

  /**
   * Whether a command the construct runs itself may run there, null when the
   * host failed to say, which stops the construct, and the shell the task
   * lent, which goes back to it; `watched` false when no policy watches the
   * command, which then runs without asking until the host runs
   * something.
   */
  answerAdmitted(shell: Shell, admitted: boolean | null, watched = true): void {
    const handle = shell.handle
    shell.flush()
    shell.forget()
    this.land(this.call('answer_admitted', handle, admitted, watched))
  }

  /**
   * The definition a call the construct runs itself runs there, null for the
   * host to run the statement, and the shell the task lent, which goes back
   * to it; `watched` false when no policy watches the call, whose name then
   * runs that definition without asking until the host runs
   * something, `outside` the bytes the session holds beside its variables as
   * a call counts them under max_env (functions, aliases and every frame's
   * positional parameters), and `failed` when the host failed to say, which
   * stops the construct.
   */
  answerCalled(
    shell: Shell,
    source: string | null,
    watched = true,
    outside = 0,
    failed = false,
  ): void {
    const handle = shell.handle
    shell.flush()
    const answered = this.call('answer_called', handle, source, watched, outside, failed)
    shell.forget()
    this.land(answered)
  }

  /**
   * The stream a pipeline stage the construct runs itself runs as there, its
   * name, its JSON configuration and whether it reads its standard input
   * through requests, null for the host to run the statement, and the shell
   * the task lent, which goes back to it; `watched` false when no policy
   * watches the command, whose name and words then run that stream without
   * asking until the host runs something, and `failed` when the host failed
   * to say, which stops the construct.
   */
  answerStreamed(
    shell: Shell,
    stream: readonly [string, Uint8Array, boolean] | null,
    watched = true,
    failed = false,
  ): void {
    const handle = shell.handle
    shell.flush()
    const answered = this.call(
      'answer_streamed',
      handle,
      stream === null ? null : [...stream],
      watched,
      failed,
    )
    shell.forget()
    this.land(answered)
  }

  /**
   * The host has let others run; the operation goes on. `clock` is the time
   * it went on at, in epoch microseconds (0 for no clock), `waiting` whether
   * a signal's trap waits for it to run the next statement, and `hidden` the
   * names and patterns a profile the session took on meanwhile hides.
   */
  answerResumed(
    clock = 0,
    waiting = false,
    hidden: readonly [readonly string[], readonly string[]] | null = null,
  ): void {
    this.land(
      this.call(
        'answer_resumed',
        clock,
        waiting,
        hidden === null ? null : [[...hidden[0]], [...hidden[1]]],
      ),
    )
  }

  /**
   * How a pipeline stage's filter came out over its standard input, run
   * whole: its status and what it wrote, null for the host to run the
   * statement.
   */
  answerFiltered(ran: readonly [number, Uint8Array] | null): void {
    this.land(this.call('answer_filtered', ran === null ? null : [...ran]))
  }

  /** The line read off the construct's input, null for its `read` to wait for one. */
  answerRead(line: Uint8Array | null): void {
    this.land(this.call('answer_read', line))
  }

  /** The host landed what the construct wrote. */
  answerLanded(): void {
    this.land(this.call('answer_landed'))
  }

  /** The host could not do what was asked; the operation stops. */
  answerFailed(): void {
    this.land(this.call('answer_failed'))
  }

  /** The result once `step` has returned null; the shell is the owner's again. */
  finish(): Outcome {
    if (this.ended === null) throw new Error('the task is running')
    return this.ended
  }

  /** Whether slices of a long list of fields are left to take. */
  more(): boolean {
    return this.left
  }

  /** The next slice of a long list of fields. */
  slice(): string[] {
    const [fields, more] = this.call('slice') as readonly [Item, boolean]
    this.left = more
    if (!more) this.release()
    return fields as string[]
  }

  /** Give the task up before the engine is done with it. */
  close(): void {
    if (!this.held) return
    this.release()
    this.call('drop')
  }
}
