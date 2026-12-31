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
import type { TSNodeLike } from '../../shell/types.ts'
import { SURROGATE } from './codec.ts'
import { type ShellExports, bytesAt, fields, instance, kinds } from './shell_module.ts'
import type { ShellHeredoc } from './types.ts'

/** The `u32`s one node takes in a parse's table: kind | field << 16 | flags << 24, then spans and links. */
const WORDS = 10
const encoder = new TextEncoder()
let trees = 0

const kept = new FinalizationRegistry<number>((handle) => {
  instance().mirage_rs_shell_drop_tree(handle)
})

/** A shell program as mirage's own parser reads it. Mirrors Python's ShellTree. */
export class ShellTree {
  /** `u32::MAX`: the extras' word for no value. */
  private static readonly NONE = 0xffffffff

  /** Parse a whole line at once. */
  static parse(source: string, aliases: Iterable<string>, extglob: boolean): ShellTree {
    const wasm = instance()
    const [length, names] = writeSource(wasm, source, aliases)
    return ShellTree.read(wasm, source, wasm.mirage_rs_shell_parse(length, names, extglob ? 1 : 0))
  }

  static read(wasm: ShellExports, source: string, count: number): ShellTree {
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
  private static readExtras(wasm: ShellExports, original?: string) {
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
    const heredocs: ShellHeredoc[] = []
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
      heredocs: ShellHeredoc[]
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

  get rootNode(): ShellNode {
    this.check()
    return new ShellNode(this, 0)
  }

  /**
   * The heredoc whose body the line ended in: its delimiter, and whether a
   * line's leading tabs go before it is compared; null outside one. Until a
   * line starting with the delimiter comes, every line is more of that body.
   * Mirrors `Tree::awaited`.
   */
  get awaits(): { readonly delimiter: string; readonly dash: boolean } | null {
    let first: ShellHeredoc | null = null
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

  get heredocs(): readonly ShellHeredoc[] {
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
export class ShellNode implements TSNodeLike {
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

  private at(index: number): ShellNode {
    return new ShellNode(this.tree, index)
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

  get children(): ShellNode[] {
    const first = this.word(8)
    return Array.from({ length: this.childCount }, (_, offset) => this.at(first + offset))
  }

  get namedChildren(): ShellNode[] {
    return this.children.filter((child) => child.isNamed)
  }

  get parent(): ShellNode | null {
    const parent = this.word(7)
    return parent === 0xffffffff ? null : this.at(parent)
  }

  private sibling(step: number): ShellNode | null {
    const parent = this.parent
    if (parent === null) return null
    const index = this.index + step
    const first = parent.word(8)
    return index >= first && index < first + parent.childCount ? this.at(index) : null
  }

  get nextSibling(): ShellNode | null {
    return this.sibling(1)
  }

  get previousSibling(): ShellNode | null {
    return this.sibling(-1)
  }

  child(index: number): ShellNode | null {
    this.owner.check()
    return index >= 0 && index < this.childCount ? this.at(this.word(8) + index) : null
  }

  /** The field a child has in this node. */
  fieldNameForChild(index: number): string | null {
    const child = this.child(index)
    const field = child === null ? 0 : (child.word(0) >>> 16) & 0xff
    return field === 0 ? null : (fields[field - 1] ?? null)
  }

  childForFieldName(name: string): ShellNode | null {
    this.owner.check()
    const field = fields.indexOf(name) + 1
    if (field === 0) return null
    return this.children.find((child) => ((child.word(0) >>> 16) & 0xff) === field) ?? null
  }

  /** The heredoc a `file_redirect` was folded from. */
  get heredoc(): ShellHeredoc | undefined {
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

/**
 * A parse run a batch at a time. Only its handle survives a turn: another line
 * can grow the instance's memory, or replace its scratch table, while this one
 * is suspended. Mirrors Python's mirage._rs.ShellParse.
 */
export class ShellParse {
  private readonly wasm = instance()
  private readonly handle: number

  constructor(
    private readonly source: string,
    aliases: Iterable<string>,
    extglob: boolean,
  ) {
    const [length, names] = writeSource(this.wasm, source, aliases)
    this.handle = this.wasm.mirage_rs_shell_start(length, names, extglob ? 1 : 0)
  }

  /** Run one batch; the tree once the line is read, null while some of it is left. */
  advance(): ShellTree | null {
    const count = this.wasm.mirage_rs_shell_advance(this.handle)
    if (count < 0) throw new Error('shell parse ended')
    return count === 0 ? null : ShellTree.read(this.wasm, this.source, count)
  }

  /** Drop what the parse holds, which Python's drops as its last reference goes. */
  close(): void {
    this.wasm.mirage_rs_shell_cancel(this.handle)
  }
}

function writeSource(
  wasm: ShellExports,
  source: string,
  aliases: Iterable<string>,
): [number, number] {
  const bytes = encodeText(source)
  const names = encoder.encode([...aliases].map((name) => `${name}\0`).join(''))
  const args = wasm.mirage_rs_args(bytes.byteLength + names.byteLength)
  bytesAt(wasm, args, bytes.byteLength).set(bytes)
  bytesAt(wasm, args + bytes.byteLength, names.byteLength).set(names)
  return [bytes.byteLength, names.byteLength]
}
