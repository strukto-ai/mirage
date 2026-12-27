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

import { hasAborted, makeAbortError } from '../utils/abort.ts'
import MIRAGE_SHELL_WASM from '#mirage-shell-wasm'
import { turn } from '../io/yield_budget.ts'
import { decodeText, encodeText } from '../shell/bytes.ts'
import type { Heredoc, ShellNode } from '../shell/types.ts'
import { compileSync } from './module.ts'
import { getLogger } from '../utils/log.ts'

const logger = getLogger('mirage.rs.shell')

export interface Exports {
  readonly memory: WebAssembly.Memory
  mirage_rs_args(len: number): number
  mirage_rs_shell_parse(len: number, aliasesLen: number, extglob: number): number
  mirage_rs_shell_start(len: number, aliasesLen: number, extglob: number): number
  mirage_rs_shell_advance(handle: number): number
  mirage_rs_shell_cancel(handle: number): void
  mirage_rs_shell_table(): number
  mirage_rs_shell_error_at(): number
  mirage_rs_shell_status(): number
  mirage_rs_shell_reads_on(): number
  mirage_rs_shell_words(
    handle: number,
    what: number,
    headLen: number,
    first: number,
    utf8: number,
    rows: number,
  ): number
  mirage_rs_shell_message(): number
  mirage_rs_shell_message_len(): number
  mirage_rs_shell_reread(handle: number, index: number): number
  mirage_rs_shell_reread_lines(): number
  mirage_rs_shell_names(): number
  mirage_rs_shell_names_len(): number
  mirage_rs_shell_extras(): number
  mirage_rs_shell_extras_len(): number
  mirage_rs_shell_text(): number
  mirage_rs_shell_text_len(): number
  mirage_rs_shell_tree(): number
  mirage_rs_shell_drop_tree(handle: number): void
  mirage_rs_engine(len: number): number
  mirage_rs_engine_output(): number
  mirage_rs_engine_output_len(): number
  mirage_rs_engine_release(): void
  mirage_rs_namespace_nodes(handle: number, count: number, len: number): number
  mirage_rs_namespace_reply(): number
  mirage_rs_namespace_walk(handle: number, later: number, len: number): number
  mirage_rs_namespace_stat(handle: number, len: number): number
  mirage_rs_namespace_tree(handle: number, count: number, len: number): number
  mirage_rs_ram_index_reply(): number
  mirage_rs_ram_index_get(handle: number, len: number): number
  mirage_rs_ram_index_stat(handle: number, len: number): number
  mirage_rs_ram_index_listing(handle: number, len: number): number
  mirage_rs_ram_index_set_dir(handle: number, len: number): number
  mirage_rs_ram_index_list(handle: number, len: number): number
  mirage_rs_ram_index_tree(handle: number, len: number): number
  mirage_rs_ram_index_observe(handle: number, len: number): number
  mirage_rs_ram_index_rows(handle: number, len: number): number
}

/** The `u32`s one node takes in a parse's table: kind | field << 16 | flags << 24, then spans and links. */
const WORDS = 10
const encoder = new TextEncoder()
const decoder = new TextDecoder()
let exports: Exports | undefined
let kinds: readonly (readonly [string, boolean])[] = []
let fields: readonly string[] = []
let trees = 0

// Each call into the instance may grow its memory, which detaches the old
// buffer: a view is taken only after the calls that fill it.
function bytesAt(wasm: Exports, ptr: number, len: number): Uint8Array {
  return new Uint8Array(wasm.memory.buffer, ptr, len)
}

// One instance of the shell module (`#mirage-shell-wasm`: the parser and the
// evaluator, small enough to instantiate synchronously anywhere) holds every
// parse tree and every session's shell for the process's life, so it is never
// swapped for a fresh one.
export function instance(): Exports {
  if (exports === undefined) {
    const imports = {
      mirage: {
        mirage_ids: drawId,
        mirage_ids_release: (source: number) => {
          idSources.delete(source)
        },
      },
    }
    const wasm = new WebAssembly.Instance(compileSync(MIRAGE_SHELL_WASM), imports)
      .exports as unknown as Exports
    if (kinds.length === 0) {
      const ptr = wasm.mirage_rs_shell_names()
      const names = decoder.decode(bytesAt(wasm, ptr, wasm.mirage_rs_shell_names_len())).split('\0')
      const end = names.indexOf('')
      kinds = names.slice(0, end).map((name) => [name.slice(1), name.startsWith('1')] as const)
      fields = names.slice(end + 1, -1)
    }
    exports = wasm
  }
  return exports
}

const kept = new FinalizationRegistry<number>((handle) => {
  instance().mirage_rs_shell_drop_tree(handle)
})

/** A shell program as mirage's own parser reads it. Mirrors Python's ShellTree. */
export class ShellTree {
  /** `u32::MAX`: the extras' word for no value. */
  private static readonly NONE = 0xffffffff

  static read(wasm: Exports, source: string, count: number): ShellTree {
    const handle = wasm.mirage_rs_shell_tree()
    try {
      const ptr = wasm.mirage_rs_shell_table()
      const table = new Uint32Array(wasm.memory.buffer, ptr, count * WORDS).slice()
      const at = wasm.mirage_rs_shell_error_at()
      let error: ShellTree['error'] = null
      if (at >= 0) error = { index: at, status: wasm.mirage_rs_shell_status() }
      const readsOn = wasm.mirage_rs_shell_reads_on() === 1
      const extras = ShellTree.readExtras(wasm, source)
      return new ShellTree(source, table, handle, error, extras, readsOn)
    } catch (error) {
      wasm.mirage_rs_shell_drop_tree(handle)
      throw error
    }
  }

  /** What a parse says of the line beyond its nodes: its extras, laid out as
   * `mirage_rs_shell_extras` describes them. */
  private static readExtras(wasm: Exports, original?: string) {
    const words = new Uint32Array(
      wasm.memory.buffer,
      wasm.mirage_rs_shell_extras(),
      wasm.mirage_rs_shell_extras_len(),
    ).slice()
    const text = bytesAt(wasm, wasm.mirage_rs_shell_text(), wasm.mirage_rs_shell_text_len())
    const [sourceBytes = 0, heredocCount = 0, inlinedCount = 0, mapCount = 0] = words
    let at = sourceBytes
    const next = (bytes: number): string => decodeText(text.subarray(at, (at += bytes)))
    const source =
      mapCount === 0 && original !== undefined && !SURROGATE.test(original)
        ? original
        : decodeText(text.subarray(0, sourceBytes))
    let word = 4
    const offsets = mapCount === 0 ? undefined : words.subarray(word, (word += mapCount))
    const heredocs: Heredoc[] = []
    for (let index = 0; index < heredocCount; index += 1, word += 11) {
      const [atSource = 0, operatorStart = 0, wordEnd = 0, bodyStart = 0, end = 0, flags = 0] =
        words.subarray(word, word + 6)
      const heredocWord = next(words[word + 6] ?? 0)
      const delimiter = next(words[word + 7] ?? 0)
      const bodyBytes = text.subarray(at, (at += words[word + 8] ?? 0))
      const failsAt = words[word + 9] ?? ShellTree.NONE
      heredocs.push({
        at: atSource,
        operatorStart,
        wordEnd,
        bodyStart,
        end,
        word: heredocWord,
        delimiter,
        body: decodeText(bodyBytes),
        quoted: (flags & 1) !== 0,
        terminated: (flags & 2) !== 0,
        dash: (flags & 4) !== 0,
        deferred:
          failsAt === ShellTree.NONE
            ? null
            : {
                at: decodeText(bodyBytes.subarray(0, failsAt)).length,
                row: words[word + 10] ?? 0,
              },
      })
    }
    const inlined = new Map<number, string>()
    for (let index = 0; index < inlinedCount; index += 1, word += 2) {
      inlined.set(words[word] ?? 0, next(words[word + 1] ?? 0))
    }
    return { source, offsets, heredocs, inlined }
  }

  /** Unique per tree, so node ids differ across trees. */
  readonly serial = trees++

  constructor(
    /** The line as typed. */
    private originalText: string,
    private nodeTable: Uint32Array,
    /** The engine's own copy of the tree, which a shell's tasks expand nodes of. */
    readonly handle: number,
    /**
     * Where in the line as typed, in UTF-16 units, bash refuses it, and the
     * status.
     */
    readonly error: {
      readonly index: number
      readonly status: number
    } | null,
    private extras: {
      source: string
      offsets: Uint32Array | undefined
      heredocs: Heredoc[]
      inlined: Map<number, string>
    },
    /**
     * Whether bash's reader takes another line before it runs the line: it
     * ended inside a construct, a quote or a heredoc's body, or on a line
     * continuation.
     */
    readonly readsOn = false,
  ) {
    kept.register(this, handle, this)
  }

  private released = false

  check(): void {
    if (this.released) throw new Error('shell tree is released')
  }

  dispose(): void {
    if (this.released) return
    this.released = true
    kept.unregister(this)
    instance().mirage_rs_shell_drop_tree(this.handle)
    this.originalText = ''
    this.nodeTable = new Uint32Array()
    this.extras = { source: '', offsets: undefined, heredocs: [], inlined: new Map() }
  }

  get original(): string {
    return this.originalText
  }

  get table(): Uint32Array {
    return this.nodeTable
  }

  get rootNode(): ShellTreeNode {
    this.check()
    return new ShellTreeNode(this, 0)
  }

  /**
   * The heredoc whose body the line ended in: its delimiter, and whether a
   * line's leading tabs go before it is compared; null outside one. Until a
   * line starting with the delimiter comes, every line is more of that body.
   * Mirrors `Tree::awaited`.
   */
  get awaits(): { readonly delimiter: string; readonly dash: boolean } | null {
    let first: Heredoc | null = null
    for (const heredoc of this.extras.heredocs) {
      if (heredoc.terminated) continue
      if (first === null || heredoc.bodyStart < first.bodyStart) first = heredoc
    }
    return first === null ? null : { delimiter: first.delimiter, dash: first.dash }
  }

  get source(): string {
    return this.extras.source
  }

  get offsets(): Uint32Array | undefined {
    return this.extras.offsets
  }

  get heredocs(): readonly Heredoc[] {
    return this.extras.heredocs
  }

  /**
   * What bash warns of while it reads the tree's heredocs, each line led by
   * `head` and its line, the input's first row being `first`: those whose
   * `<<` stands on the input's first `rows` rows, or all.
   */
  warnings(head: string, first: number, rows?: number | null): string {
    return this.words(1, head, first, false, rows ?? ShellTree.NONE)
  }

  /**
   * The tree's refusal as bash prints it, each line led by `head` and its
   * line, the input's first row being `first`, under a UTF-8 locale or not
   * (`utf8`).
   */
  refusal(head: string, first: number, utf8: boolean): string {
    this.check()
    return this.error === null ? '' : this.words(0, head, first, utf8, ShellTree.NONE)
  }

  private words(what: number, head: string, first: number, utf8: boolean, rows: number): string {
    this.check()
    const wasm = instance()
    const bytes = encodeText(head)
    bytesAt(wasm, wasm.mirage_rs_args(bytes.byteLength), bytes.byteLength).set(bytes)
    const len = wasm.mirage_rs_shell_words(
      this.handle,
      what,
      bytes.byteLength,
      first,
      utf8 ? 1 : 0,
      rows,
    )
    return decodeText(bytesAt(wasm, wasm.mirage_rs_shell_message(), len))
  }

  inlined(index: number): string | undefined {
    this.check()
    return this.extras.inlined.get(index)
  }

  /**
   * Each node under node `index`, a `$( )` body bash reads again as it prints
   * it, by id: the line `$LINENO` numbers it by and the line it ends on, from 0.
   */
  rereadLines(index: number): Map<number, readonly [number, number]> {
    this.check()
    const wasm = instance()
    const len = wasm.mirage_rs_shell_reread(this.handle, index)
    const numbers = new Uint32Array(wasm.memory.buffer, wasm.mirage_rs_shell_reread_lines(), len)
    const lines = new Map<number, readonly [number, number]>()
    for (let at = 0; at + 2 < len; at += 3) {
      lines.set(this.serial * 0x1000000 + (numbers[at] ?? 0), [
        numbers[at + 1] ?? 0,
        numbers[at + 2] ?? 0,
      ])
    }
    return lines
  }

  /**
   * The line as typed under nodes `start` to `end`, less the line continuations
   * the parser dropped: those no unit of the nodes came from, outside the
   * heredocs it folded. Mirrors the parser's `Tree::typed`.
   */
  typed(start: number, end: number): string {
    this.check()
    const { offsets, original } = this
    const to = Math.min((offsets?.[end - 1] ?? end - 1) + 1, original.length)
    const from = Math.min(offsets?.[start] ?? start, to)
    const kept = new Uint8Array(to - from)
    const keep = (a: number, b: number): void => {
      for (let at = Math.max(a, from); at < Math.min(b, to); at++) kept[at - from] = 1
    }
    for (let index = start; index < end; index++) {
      const at = offsets?.[index] ?? index
      keep(at, at + 1)
    }
    for (const heredoc of this.heredocs) {
      keep(heredoc.operatorStart, heredoc.wordEnd)
      keep(heredoc.bodyStart, heredoc.end)
    }
    let out = ''
    let chunk = from
    for (let at = from; at < to - 1; at++) {
      if (
        original[at] === '\\' &&
        original[at + 1] === '\n' &&
        kept[at - from] === 0 &&
        kept[at + 1 - from] === 0
      ) {
        out += original.slice(chunk, at)
        chunk = at + 2
        at++
      }
    }
    return out + original.slice(chunk, to)
  }
}

/**
 * One node of a ShellTree: the kinds, fields and spans tree-sitter-bash
 * gives, offsets and columns in UTF-16 units as a string index counts them.
 */
export class ShellTreeNode implements ShellNode {
  constructor(
    private readonly owner: ShellTree,
    readonly index: number,
  ) {}

  get tree(): ShellTree {
    this.owner.check()
    return this.owner
  }

  private word(offset: number): number {
    return this.tree.table[this.index * WORDS + offset] ?? 0
  }

  private at(index: number): ShellTreeNode {
    return new ShellTreeNode(this.tree, index)
  }

  get id(): number {
    return this.tree.serial * 0x1000000 + this.index
  }

  get type(): string {
    return kinds[this.word(0) & 0xffff]?.[0] ?? 'ERROR'
  }

  get isNamed(): boolean {
    return ((this.word(0) >>> 24) & 1) !== 0
  }

  get startIndex(): number {
    return this.word(1)
  }

  get endIndex(): number {
    return this.word(2)
  }

  get startPosition(): { row: number; column: number } {
    return { row: this.word(3), column: this.word(4) }
  }

  get endPosition(): { row: number; column: number } {
    return { row: this.word(5), column: this.word(6) }
  }

  get text(): string {
    return this.tree.source.slice(this.startIndex, this.endIndex)
  }

  get childCount(): number {
    return this.word(9)
  }

  get children(): ShellTreeNode[] {
    const first = this.word(8)
    return Array.from({ length: this.childCount }, (_, offset) => this.at(first + offset))
  }

  get namedChildren(): ShellTreeNode[] {
    return this.children.filter((child) => child.isNamed)
  }

  get parent(): ShellTreeNode | null {
    const parent = this.word(7)
    return parent === 0xffffffff ? null : this.at(parent)
  }

  private sibling(step: number): ShellTreeNode | null {
    const parent = this.parent
    if (parent === null) return null
    const index = this.index + step
    const first = parent.word(8)
    return index >= first && index < first + parent.childCount ? this.at(index) : null
  }

  get nextSibling(): ShellTreeNode | null {
    return this.sibling(1)
  }

  get previousSibling(): ShellTreeNode | null {
    return this.sibling(-1)
  }

  child(index: number): ShellTreeNode | null {
    this.owner.check()
    return index >= 0 && index < this.childCount ? this.at(this.word(8) + index) : null
  }

  /** The field a child has in this node. */
  fieldNameForChild(index: number): string | null {
    const child = this.child(index)
    const field = child === null ? 0 : (child.word(0) >>> 16) & 0xff
    return field === 0 ? null : (fields[field - 1] ?? null)
  }

  childForFieldName(name: string): ShellTreeNode | null {
    this.owner.check()
    const field = fields.indexOf(name) + 1
    if (field === 0) return null
    return this.children.find((child) => ((child.word(0) >>> 16) & 0xff) === field) ?? null
  }

  /** The heredoc a `file_redirect` was folded from. */
  get heredoc(): Heredoc | undefined {
    if (this.type !== 'file_redirect') return undefined
    const opens = this.children
      .filter((child) => child.type === '<')
      .map((child) => child.startIndex)
    return this.tree.heredocs.find((heredoc) => opens.includes(heredoc.at))
  }

  /** The node's text in the line as typed, the heredoc bodies it holds included. */
  get sourceText(): string {
    const { startIndex: start, endIndex: end, tree } = this
    if (this.parent === null) return tree.original
    if (!tree.heredocs.some((heredoc) => start <= heredoc.at && heredoc.at < end)) return this.text
    if (end <= start) return ''
    return tree.typed(start, end)
  }

  /** The node's text with the heredoc bodies the line reads after a substitution in it moved inside it. */
  get inlined(): string | undefined {
    return this.tree.inlined(this.index)
  }

  /** Each node under this one as bash prints a `$( )` body it reads again (`ShellTree.rereadLines`). */
  rereadLines(): ReadonlyMap<number, readonly [number, number]> {
    return this.tree.rereadLines(this.index)
  }

  /** Where each UTF-16 unit of the tree's source came from in the line as typed, then its end. */
  get offsets(): Uint32Array | undefined {
    return this.tree.offsets
  }

  /** What bash warns of while it reads the tree's heredocs, as `ShellTree.warnings` words it. */
  warnings(head: string, first: number, rows?: number | null): string {
    return this.tree.warnings(head, first, rows)
  }

  /** The tree's refusal, as `ShellTree.error` gives it. */
  get error(): ShellTree['error'] {
    return this.tree.error
  }

  /** The tree's refusal as bash prints it, as `ShellTree.refusal` words it. */
  refusal(head: string, first: number, utf8: boolean): string {
    return this.tree.refusal(head, first, utf8)
  }
}

export type PrintMode = 'command' | 'loop_head' | 'case_head'

export function printShellNode(node: ShellTreeNode, mode: PrintMode): string {
  return printed('print_node', [node.tree.handle, node.index, mode])
}

/** The stages of the job `node` starts, as `jobs` names them. */
export function printShellJob(node: ShellTreeNode): string[] {
  const stages = batch([['shell', 'print_job', node.tree.handle, node.index]], true)
  return (stages as Uint8Array[]).map((text) => decodeText(text))
}

export function printShellFunction(
  name: string,
  source: string,
  aliases: ReadonlyMap<string, string>,
): string {
  return printed('print_function', [name, source, [...aliases]])
}

export function printParsedFunction(
  name: string,
  node: ShellTreeNode,
  aliases: ReadonlyMap<string, string>,
): string {
  return printed('print_parsed_function', [name, node.tree.handle, node.index, [...aliases]])
}

/** Split one `read` line into at most `slots` fields on `ifs`, 0 for every field. */
export function readFields(text: string, ifs: string, slots: number, raw: boolean): string[] {
  return texts(engine('shell', 'read_fields', [text, ifs, slots, raw]))
}

/**
 * Whether a construct runs every one of a line's `statements` itself,
 * `functions` the session's definitions by name, its `set -o` options on in
 * `options`, and `errTrap` whether an ERR action is set.
 */
export function quick(
  statements: readonly ShellTreeNode[],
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
export function readText(text: string, raw: boolean): string {
  return engine('shell', 'read_text', [text, raw]) as string
}

/** The characters `piece` leaves once backslashes are processed, and whether a backslash ends it. */
export function readCounted(piece: string, escaped: boolean): readonly [number, boolean] {
  return engine('shell', 'read_counted', [piece, escaped]) as readonly [number, boolean]
}

/**
 * Parse a shell program with mirage's own bash parser: tree-sitter-bash's
 * node kinds, fields and spans, bash's reading where that grammar misreads
 * bash. `aliases` are the names the shell expands as aliases: one is a
 * command where a command starts, never a reserved word. Mirrors Python's
 * parse_shell.
 */
export function parseShell(
  source: string,
  aliases: Iterable<string> = [],
  extglob = true,
): ShellTree {
  const wasm = instance()
  const [length, names] = writeSource(wasm, source, aliases)
  return ShellTree.read(wasm, source, wasm.mirage_rs_shell_parse(length, names, extglob ? 1 : 0))
}

/** Only a handle survives a turn. Another line can grow WASM memory
 * or replace the scratch table while this one is suspended. */
export async function parseShellAsync(
  source: string,
  aliases: Iterable<string>,
  extglob: boolean,
  signal?: AbortSignal,
): Promise<ShellTree> {
  if (hasAborted(signal)) throw makeAbortError(signal)
  const wasm = instance()
  const [length, names] = writeSource(wasm, source, aliases)
  const handle = wasm.mirage_rs_shell_start(length, names, extglob ? 1 : 0)
  try {
    for (;;) {
      const count = wasm.mirage_rs_shell_advance(handle)
      if (count < 0) throw new Error('shell parse ended')
      if (count > 0) return ShellTree.read(wasm, source, count)
      await turn()
      if (hasAborted(signal)) throw makeAbortError(signal)
    }
  } finally {
    wasm.mirage_rs_shell_cancel(handle)
  }
}

function writeSource(wasm: Exports, source: string, aliases: Iterable<string>): [number, number] {
  const bytes = encodeText(source)
  const names = encoder.encode([...aliases].map((name) => `${name}\0`).join(''))
  const args = wasm.mirage_rs_args(bytes.byteLength + names.byteLength)
  bytesAt(wasm, args, bytes.byteLength).set(bytes)
  bytesAt(wasm, args + bytes.byteLength, names.byteLength).set(names)
  return [bytes.byteLength, names.byteLength]
}

/**
 * One item of the engine's layout (`rust/wasm/src/codec.rs`): text is shell
 * text, a `number` an integer that fits a float, a `bigint` one read exactly,
 * a `Uint8Array` raw bytes.
 */
export type Item =
  | null
  | boolean
  | number
  | bigint
  | string
  | Uint8Array
  | readonly Item[]
  | ReadonlyMap<Item, Item>

// A lone surrogate stands for a byte, which only `encodeText` writes.
const SURROGATE = /[\uD800-\uDFFF]/

/** A reusable request buffer for one engine instance. Its tagged shell
 * items use a different encoding from the filesystem's direct calls. */
class ItemWriter {
  // A short ASCII string can be copied without allocating its own buffer.
  private static readonly SHORT_TEXT = 64
  private buffer = new Uint8Array(4096)
  private view = new DataView(this.buffer.buffer)
  private used = 0

  encode(item: Item): Uint8Array {
    this.used = 0
    this.encodeItem(item)
    return this.buffer.subarray(0, this.used)
  }

  get capacity(): number {
    return this.buffer.byteLength
  }

  private room(len: number): void {
    if (this.used + len <= this.buffer.length) return
    const grown = new Uint8Array(Math.max(this.buffer.length * 2, this.used + len))
    grown.set(this.buffer.subarray(0, this.used))
    this.buffer = grown
    this.view = new DataView(this.buffer.buffer)
  }

  private putWord(tag: number, value: number): void {
    this.room(5)
    this.buffer[this.used] = tag
    this.view.setUint32(this.used + 1, value, true)
    this.used += 5
  }

  private putWide(tag: number, value: bigint): void {
    this.room(9)
    this.buffer[this.used] = tag
    this.view.setBigInt64(this.used + 1, value, true)
    this.used += 9
  }

  /** A safe integer as the engine's int, its two halves written as they are. */
  private putInt(value: number): void {
    this.room(9)
    const high = Math.floor(value / 0x100000000)
    this.buffer[this.used] = 3
    this.view.setUint32(this.used + 1, value - high * 0x100000000, true)
    this.view.setInt32(this.used + 5, high, true)
    this.used += 9
  }

  /** A short ASCII string's units as its bytes; false, writing nothing, for any other. */
  private putAscii(text: string): boolean {
    const len = text.length
    if (len > ItemWriter.SHORT_TEXT) return false
    this.room(5 + len)
    const start = this.used + 5
    for (let index = 0; index < len; index++) {
      const unit = text.charCodeAt(index)
      if (unit > 0x7f) return false
      this.buffer[start + index] = unit
    }
    this.buffer[this.used] = 4
    this.view.setUint32(this.used + 1, len, true)
    this.used = start + len
    return true
  }

  private putBytes(tag: number, bytes: Uint8Array): void {
    this.putWord(tag, bytes.byteLength)
    this.room(bytes.byteLength)
    this.buffer.set(bytes, this.used)
    this.used += bytes.byteLength
  }

  private encodeItem(item: Item): void {
    if (item === null) {
      this.room(1)
      this.buffer[this.used++] = 0
    } else if (typeof item === 'boolean') {
      this.room(1)
      this.buffer[this.used++] = item ? 2 : 1
    } else if (typeof item === 'number') {
      const whole = Math.trunc(item)
      if (Number.isSafeInteger(whole)) this.putInt(whole)
      else this.putWide(3, BigInt(whole))
    } else if (typeof item === 'bigint') {
      this.putWide(7, item)
    } else if (typeof item === 'string') {
      if (!this.putAscii(item)) {
        this.putBytes(4, SURROGATE.test(item) ? encodeText(item) : encoder.encode(item))
      }
    } else if (item instanceof Uint8Array) {
      this.putBytes(8, item)
    } else if (item instanceof Map) {
      this.putWord(6, item.size)
      for (const [key, value] of item as ReadonlyMap<Item, Item>) {
        this.encodeItem(key)
        this.encodeItem(value)
      }
    } else {
      const items = item as readonly Item[]
      this.putWord(5, items.length)
      for (const element of items) this.encodeItem(element)
    }
  }
}

const scratch = new WeakMap<Exports, ItemWriter>()

function decodeItem(bytes: Uint8Array, view: DataView, at: { pos: number }): Item {
  const tag = bytes[at.pos++]
  switch (tag) {
    case 0:
      return null
    case 1:
      return false
    case 2:
      return true
    case 3: {
      const value = view.getInt32(at.pos + 4, true) * 0x100000000 + view.getUint32(at.pos, true)
      at.pos += 8
      return value
    }
    case 4:
    case 8: {
      const len = view.getUint32(at.pos, true)
      at.pos += 4
      const body = bytes.subarray(at.pos, (at.pos += len))
      return tag === 4 ? decodeText(body) : body.slice()
    }
    case 5: {
      const count = view.getUint32(at.pos, true)
      at.pos += 4
      const items: Item[] = []
      for (let index = 0; index < count; index++) items.push(decodeItem(bytes, view, at))
      return items
    }
    case 6: {
      const count = view.getUint32(at.pos, true)
      at.pos += 4
      const map = new Map<Item, Item>()
      for (let index = 0; index < count; index++) {
        const key = decodeItem(bytes, view, at)
        map.set(key, decodeItem(bytes, view, at))
      }
      return map
    }
    case 7: {
      const value = view.getBigInt64(at.pos, true)
      at.pos += 8
      return value
    }
    default:
      throw new Error(`the engine replied with tag ${String(tag)}`)
  }
}

// The shells closed since the last request, dropped ahead of the next one
// rather than in calls of their own.
const closing: number[] = []

/** Run one engine request: its target, operation and arguments; its reply. */
export function engine(
  target: 'shell' | 'task' | 'namespace' | 'ram_index',
  op: string,
  args: readonly Item[],
): Item {
  return batch([[target, op, ...args]])
}

/** Run engine requests in order in one call; the last one's reply. */
function batch(requests: readonly (readonly Item[])[], releaseScratch = false): Item {
  const all = [...closing.splice(0).map((handle) => ['shell', 'drop', handle]), ...requests]
  const [first, ...rest] = all
  return send(first !== undefined && rest.length === 0 ? first : all, releaseScratch)
}

function send(request: Item, releaseScratch: boolean): Item {
  const wasm = instance()
  let writer = scratch.get(wasm)
  if (writer === undefined) {
    writer = new ItemWriter()
    scratch.set(wasm, writer)
  }
  let used = 0
  let length = 0
  let status: number | undefined
  try {
    const requestBytes = writer.encode(request)
    used = requestBytes.byteLength
    const ptr = wasm.mirage_rs_args(used)
    bytesAt(wasm, ptr, used).set(requestBytes)
    status = wasm.mirage_rs_engine(used)
    length = wasm.mirage_rs_engine_output_len()
    const out = bytesAt(wasm, wasm.mirage_rs_engine_output(), length)
    if (status !== 0) throw new Error(decoder.decode(out))
    return decodeItem(out, new DataView(out.buffer, out.byteOffset, out.byteLength), { pos: 0 })
  } finally {
    if (releaseScratch) {
      if (status !== undefined && (used > 64 * 1024 || length > 64 * 1024)) {
        wasm.mirage_rs_engine_release()
      }
      if (writer.capacity > 64 * 1024) scratch.delete(wasm)
    }
  }
}

function printed(op: string, args: readonly Item[]): string {
  const result = batch([['shell', op, ...args]], true)
  if (!(result instanceof Uint8Array)) throw new Error('expected bytes from the shell printer')
  return decodeText(result)
}

// The id sources shells draw `$RANDOM`'s first seeds from, by the number the
// engine holds each under until the last shell drawing from it goes.
const idSources = new Map<number, () => number>()
let nextSource = 0

function idSource(ids: () => number): number {
  nextSource += 1
  idSources.set(nextSource, ids)
  return nextSource
}

/** The ids a source hands out, 0 once it threw: a seed is no failure. */
function drawId(source: number): number {
  try {
    return (idSources.get(source)?.() ?? 0) >>> 0
  } catch (error) {
    logger.debug?.(`id source failed, seeding from 0: ${String(error)}`)
    return 0
  }
}

/** A shell's value as the engine holds it: text, or an array's elements. */
export type RawValue = string | ReadonlyMap<bigint, string> | ReadonlyMap<string, string> | null

/** A managed variable's pointer: source, reference, key, eager. */
export type Managed = readonly [string, string, string, boolean]

/** A record: the value, null for declared but unset; the cluster `declare -p` prints; the pointer. */
export type ShellRecord = readonly [RawValue, string, Managed | null]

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
      ShellTreeNode,
      readonly [number, number] | null,
      readonly string[] | null,
    ]
  | readonly ['process', Shell, ShellTreeNode]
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
      readonly ShellTreeNode[],
      Uint8Array,
    ]
  | readonly ['admit', Shell, string, readonly string[], ShellTreeNode | null]
  | readonly ['call', Shell, string, readonly string[], ShellTreeNode | null]
  | readonly ['stream', Shell, string, readonly string[], ShellTreeNode | null]
  | readonly ['filter', string, Uint8Array, boolean, Uint8Array]
  | readonly ['read']
  | readonly ['land', Shell, Uint8Array]
  | readonly ['pause', Shell]

/** A C-style `for` expression: its nodes and the node whose start ends its text. */
export type ShellSlot = readonly [readonly ShellTreeNode[], ShellTreeNode | null]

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

function texts(items: Item): string[] {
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
    return texts(this.call('visible_names', kind))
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
    return texts(this.call('names'))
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
    return texts(this.call('listing', letters, skip))
  }

  /**
   * The variable lines a bare `set` prints, sorted by name, the running
   * command's temporaries in `skip` left out.
   */
  assignments(skip: readonly string[]): string[] {
    return texts(this.call('assignments', skip))
  }

  /** Open a function call's scope; the token closes it. */
  enter(): number | null {
    return this.call('enter') as number | null
  }

  leave(outer: number | null): void {
    this.call('leave', outer)
  }

  inFunction(): boolean {
    return this.call('in_function') as boolean
  }

  isLocal(name: string): boolean {
    return this.call('is_local', name) as boolean
  }

  /** The names the running function made local, sorted. */
  locals(): string[] {
    return this.call('locals') as string[]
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
  expand(node: ShellTreeNode, mode: string): ShellTask {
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
    lists: readonly (readonly (readonly [ShellTreeNode, number])[] | null)[],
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
    statements: readonly (readonly (readonly [ShellTreeNode, number])[] | null)[],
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
    statements: readonly (readonly (readonly [ShellTreeNode, number])[] | null)[],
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
    statements: readonly (readonly (readonly [ShellTreeNode, number])[] | null)[],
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
    arms: readonly (readonly [readonly ShellTreeNode[], number, string])[],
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
  runList(
    statements: readonly (readonly (readonly [ShellTreeNode, number])[] | null)[],
  ): ShellTask {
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

  private node(index: Item): ShellTreeNode {
    if (this.tree === null) throw new Error('this task names no node')
    return new ShellTreeNode(this.tree, index as number)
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
  private units(node: ShellTreeNode, span: readonly [number, number]): readonly [number, number] {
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
