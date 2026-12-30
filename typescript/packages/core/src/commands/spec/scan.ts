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

import { resolvePath } from '../../utils/path.ts'
import { Refusals, checkValue, wordChoiceDests } from './checks.ts'
import { type CompiledSpec, expandGitLong, expandLong, expandTableLong } from './compile.ts'
import {
  DASH_LETTER,
  DIGIT_OPTIONS,
  EQUALS_SHORT_VALUES,
  FLOAT_VALUE,
  IN_ORDER_OPERANDS,
  LETTER_OPTIONS,
  LONG_OPTION_TABLES,
  LONG_SYNONYMS,
  NEGATIVE_NUMBER,
  NEGATIVE_NUMBER_OPERANDS,
  NO_LONG_OPTIONS,
  NUMERIC_SHORT,
  OPERAND,
  OWN_OPTION_LOOP,
  READS_PAST_REFUSAL,
  REFUSED,
  SOLE_ARGUMENT_LONG_OPTIONS,
  SPELLED,
  SPELLED_WORDS,
  TAPED_OPERANDS,
  WHOLE_WORD_LONG_OPTIONS,
} from './constants.ts'
import { flagOccurrences } from './flag_view.ts'
import type { OldStyleArgv } from './oldstyle.ts'
import {
  type Attached,
  type CommandSpec,
  NegativeNumberArgument,
  type ParsedFlagValue,
  UsageStyle,
  type ValueType,
} from './types.ts'

/**
 * One reading of a line's words against its grammar, in the order typed.
 *
 * This is getopt_long's reading, but for what the program that reads the line
 * does its own way: `program` names the builtin whose measured tables in
 * `constants.ts` hold, and is empty for any other. Both a table and the
 * builtin's name are facts about one real program, so a mount's own command
 * registered under a builtin's name has neither.
 *
 * The flag bag, the operands and every refusal stay on the scan, for the
 * parser to settle what the line left out. `old` holds the words the scan
 * reads in place of `argv`, where the program takes an old option style;
 * `passesThrough` says another parser reads the line next, so a dashed word
 * this grammar does not declare is its to refuse; `abbreviations` are that
 * parser's long options, which an abbreviated one is resolved against.
 * Mirrors Python's `Scan`.
 */
export class Scan {
  readonly flags: Record<string, ParsedFlagValue> = {}
  readonly tape = flagOccurrences(this.flags)
  readonly refusals = new Refusals([], this.tape)
  readonly invalidOptions: string[] = []
  readonly ambiguousOptions: [string, readonly string[]][] = []
  readonly needsValueOptions: string[] = []
  // The operands, where each stood in argv, and the directory it resolves
  // against.
  readonly rawArgs: string[] = []
  readonly rawIndices: number[] = []
  readonly rawBases: string[] = []
  readonly attached: Attached[] = []
  // Per-position kinds aligned with argv (null = a word the scan never reads,
  // such as tar's empty old-style cluster). Positions, not value sets, so the
  // same word can be TEXT in one slot and PATH in another:
  //   grep  *.txt  *.txt                  -> [TEXT, PATH]
  //   find  /data  -name  *.txt           -> [PATH, TEXT, TEXT]
  //   tar   ""  f.txt                     -> [null, PATH]
  readonly wordKinds: (ValueType | null)[]
  // The positions the scan stood on: an option word or an operand.
  readonly scanned: boolean[]
  readonly wordBases: (string | null)[]
  readonly wordChoiceDests: ReadonlySet<string>

  // The words read, and the position in argv each one came from: tar's old
  // cluster is one word per letter here, every one of them at the cluster's
  // own position.
  private readonly words: readonly string[]
  private readonly origins: readonly number[]
  private readonly clap: boolean
  // Whether a dashed word nothing declares is an operand rather than refused,
  // and whether the program has no long-option parser at all, so never expands
  // an abbreviation. A line handed on puts such a word in the node's textual
  // rest slot when it has one (git's `log -p`, and a script root whose whole
  // line is forwarded) and refuses it here when it has none (`pager
  // --frobnicate`). The rest kind can answer that for a CLI's node and could
  // not for a GNU command: a node's textual rest is the pass-through slot,
  // while basename's is a list of names, and eleven GNU specs share basename's
  // shape.
  private readonly noLongOptions: boolean
  private readonly dashedOperands: boolean
  private readonly tapesOperands: boolean
  // The directory the next path operand resolves against. It only ever moves
  // for a spec that declares operandBase.
  private base: string
  private at = 0
  private stopped = false
  private endOfFlags = false
  private excluding = false
  // The letters of a cluster after one getopt refused, which a program that
  // reads past a refusal reads on as a cluster of their own in the same word
  // (`du -ydx` refuses y, then the depth x).
  private unread: string | null = null

  constructor(
    private readonly spec: CommandSpec,
    readonly cs: CompiledSpec,
    private readonly argv: readonly string[],
    old: OldStyleArgv | null,
    readonly cwd: string,
    readonly program: string,
    private readonly passesThrough: boolean,
    private readonly abbreviations: readonly string[] | undefined,
  ) {
    this.words = old?.argv ?? argv
    this.origins = old?.origins ?? argv.map((_, position) => position)
    this.clap = spec.usageStyle === UsageStyle.CLAP
    this.noLongOptions = passesThrough
      ? cs.restKind !== null && cs.restKind !== 'path' && !cs.remainder
      : NO_LONG_OPTIONS.has(program)
    this.dashedOperands =
      this.noLongOptions ||
      (passesThrough ? spec.allowDashedOperands : SOLE_ARGUMENT_LONG_OPTIONS.has(program))
    // git's --all stands for the refs where it was typed among the revisions,
    // so the tape of a line handed on keeps the operands too.
    this.tapesOperands =
      passesThrough ||
      IN_ORDER_OPERANDS.has(program) ||
      OWN_OPTION_LOOP.has(program) ||
      TAPED_OPERANDS.has(program) ||
      (this.clap && cs.rest === null)
    this.wordChoiceDests = wordChoiceDests(spec)
    this.wordKinds = new Array<ValueType | null>(argv.length).fill(null)
    this.scanned = new Array<boolean>(argv.length).fill(false)
    this.wordBases = new Array<string | null>(argv.length).fill(null)
    this.base = cwd
  }

  /** Read the words to the end, or to where the program stops. */
  run(): void {
    while (this.at < this.words.length && !this.stopped) {
      const word = this.unread ?? this.words[this.at] ?? ''
      this.unread = null
      const slot = this.origins[this.at] ?? -1
      // Keep option words literal: the shape heuristic would treat
      // `-o/data/out` as a relative path. Values and operands receive their
      // own kinds.
      this.wordKinds[slot] = 'str'
      this.scanned[slot] = true
      this.read(word)
    }
  }

  private read(word: string): void {
    if (this.spec.ignoreTokens.has(word)) {
      // Expression syntax, never an operand of the declared kind: `find
      // /d \( -name x \) ! -empty` would otherwise classify "(", ")" and
      // "!" as PATH operands, giving find three phantom start points on
      // top of the real one.
      this.at += 1
      return
    }
    if (this.endOfFlags || this.isMember(word)) {
      this.takeOperand(word)
      return
    }
    if (this.program === 'unzip' && this.rawArgs.length > 0 && word === '-x') {
      this.excluding = true
    }
    if (SPELLED_WORDS[this.program]?.has(word) === true) this.tape.push([SPELLED, word])
    if (word === '--') {
      this.endOfFlags = true
      this.at += 1
    } else if (this.refusesDashedValue(word)) {
      return
    } else if (word.startsWith('--')) {
      this.readLong(word)
    } else if (
      word.startsWith('-') &&
      word.length > 1 &&
      (!LETTER_OPTIONS.has(this.program) || DASH_LETTER.test(word))
    ) {
      this.readShort(word)
    } else {
      this.takeOperand(word)
      // argparse's REMAINDER: the first operand ends option parsing, so a
      // script's own flags reach the script instead of being read as the
      // interpreter's.
      if (this.cs.remainder) this.endOfFlags = true
    }
  }

  /**
   * Whether unzip takes a word for a member pattern: after the archive,
   * Info-ZIP reads only the first `-x` and `-d[DIR]` as options.
   */
  private isMember(word: string): boolean {
    return (
      this.program === 'unzip' &&
      this.rawArgs.length > 0 &&
      (this.excluding || word !== '-x') &&
      ('-d' in this.flags || !word.startsWith('-d'))
    )
  }

  /**
   * Whether clap takes no value for an option from the dashed word after it.
   * An option it knows ends the line there; one it does not know is what it
   * names, so the scan goes on to it.
   */
  private refusesDashedValue(word: string): boolean {
    const cs = this.cs
    const following = this.words[this.at + 1]
    if (
      !this.clap ||
      following?.startsWith('-') !== true ||
      following === '-' ||
      !(cs.longValueSpellings.has(word) || cs.valueSpellings.includes(word)) ||
      acceptsNegativeNumber(cs, word, following)
    ) {
      return false
    }
    const option = following.startsWith('--')
      ? (following.split('=', 1)[0] ?? '')
      : following.slice(0, 2)
    if (!cs.dest.has(option) && option !== '--' && option !== '-h') {
      this.at += 1
      return true
    }
    this.needsValueOptions.push(word)
    this.refusals.refuse('needs_value')
    this.stopped = true
    return true
  }

  /** Read a word that starts with two dashes. */
  private readLong(word: string): void {
    const cs = this.cs
    if (SOLE_ARGUMENT_LONG_OPTIONS.has(this.program) && this.argv.length !== 1) {
      // gnulib's parse_long_options reads argv[1] only when it is the whole
      // line, so outside that one-argument window the program has no long
      // options to recognize and the word is an operand whether or not it is
      // declared: `expr --help x` is a syntax error on `x`, not a help
      // request.
      this.takeOperand(word)
      return
    }
    const cut = WHOLE_WORD_LONG_OPTIONS.has(this.program) ? -1 : word.indexOf('=')
    const typed = cut === -1 ? word : word.slice(0, cut)
    const value = cut === -1 ? null : word.slice(cut + 1)
    const spelling = this.spelledOut(word, typed)
    if (spelling === null) {
      this.at += 1
      return
    }
    const arity = cs.nargsByDest.get(cs.destOf(spelling))
    if (cs.variadicSpellings.has(spelling)) {
      this.readVariadic(spelling, value)
    } else if (value !== null) {
      this.readLongValue(word, spelling, value, arity)
    } else if (cs.longBoolSpellings.has(spelling)) {
      this.readFlag(spelling)
    } else if (arity !== undefined || cs.longValueSpellings.has(spelling)) {
      if (this.at + (arity ?? 1) >= this.words.length) {
        this.refuse('needs_value', spelling, spelling)
        this.at += 1
      } else if (arity === undefined) {
        this.takeNext(spelling)
      } else {
        this.takeValues(spelling, arity)
      }
    } else if (this.dashedOperands) {
      this.takeOperand(word)
    } else {
      this.refuse('invalid', word, word)
      this.at += 1
    }
  }

  /**
   * Read a long option typed with its value, `--name=value`. `arity` is how
   * many values the option takes, undefined for the usual one or none.
   */
  private readLongValue(
    word: string,
    spelling: string,
    value: string,
    arity: number | undefined,
  ): void {
    const cs = this.cs
    const boolean = cs.longBoolSpellings.has(spelling)
    if (arity === 1) {
      this.takeValues(spelling, arity, value)
      return
    }
    if (
      arity === undefined &&
      (cs.longValueSpellings.has(spelling) || cs.longOptionalSpellings.has(spelling))
    ) {
      this.takeAttached(spelling, value)
      return
    }
    if (arity === undefined && this.dashedOperands && !(this.passesThrough && boolean)) {
      // A CLI's pass-through slot takes a word its node does not know; a flag
      // it declares, handed a value, is still that flag misused (clap's
      // "unexpected value").
      this.takeOperand(word)
      return
    }
    if (arity === undefined && boolean) {
      // getopt_long knows the option, so it refuses the VALUE and names the
      // option without it, which is a different message from the unrecognized
      // one (`grep --byte-offset=2` is "option '--byte-offset' doesn't allow
      // an argument", not "unrecognized option '--byte-offset=2'"). Reported
      // as the canonical spelling plus the typed value, because GNU names the
      // canonical one even for an abbreviation -- `grep --byte=2` answers for
      // --byte-offset -- and because the programs that word this as an unknown
      // option quote the value along with it.
      this.refuse('unexpected_value', word, `${spelling}=${value}`)
    } else {
      // An option of several values has no `=` form (jq refuses `--arg=name`
      // as an unknown option).
      this.refuse('invalid', word, word)
    }
    this.at += 1
  }

  /**
   * The option a long word names; the word itself where it names none, and
   * null for an abbreviation of several, refused. `typed` is its option part.
   *
   * getopt_long: an exact spelling always wins; otherwise an unambiguous
   * prefix expands to its declared spelling (grep --rec) and an ambiguous one
   * is refused with every possibility, naming the word as typed, `=value` and
   * all (`ls: option '--re=x' is ambiguous`). A program with no long-option
   * parser keeps exact-only matching: its unknown dash tokens are operands,
   * not typos. expr inside its one-argument window is a real getopt_long call,
   * so `expr --h` does resolve to --help.
   */
  private spelledOut(word: string, typed: string): string | null {
    const cs = this.cs
    if (cs.dest.has(typed)) return typed
    const table = LONG_OPTION_TABLES[this.program]
    let found: readonly string[]
    if (this.abbreviations !== undefined) {
      const resolved = expandGitLong(this.abbreviations, typed)
      if (resolved === null || !('ambiguous' in resolved)) {
        return resolved !== null && cs.dest.has(resolved.spelling) ? resolved.spelling : typed
      }
      found = resolved.ambiguous
    } else if (table !== undefined) {
      // The program's own table decides, since a prefix of an option mirage
      // never declared is still ambiguous.
      found = expandTableLong(table, typed)
      if (found.length === 1) {
        const group = table.find((names) => names[0] === found[0])
        return group?.find((name) => cs.dest.has(name)) ?? typed
      }
    } else if (!this.noLongOptions && this.spec.allowAbbrev) {
      const own = `${this.program} `
      const synonyms = new Map(
        [...LONG_SYNONYMS]
          .filter(([key]) => key.startsWith(own))
          .map(([key, same]) => [key.slice(own.length), same]),
      )
      found = expandLong(cs, typed, synonyms)
      if (found.length === 1) return found[0] ?? typed
    } else {
      return typed
    }
    if (found.length === 0) return typed
    this.ambiguousOptions.push([word, found])
    this.refusals.refuse('ambiguous')
    return null
  }

  /** Read an option that takes every word up to the next option. */
  private readVariadic(spelling: string, value: string | null): void {
    const words = this.words
    let stop = this.at + 1
    if (value === null && stop < words.length && words[stop] !== '--') stop += 1
    for (; stop < words.length; stop += 1) {
      const word = words[stop] ?? ''
      if (word.startsWith('--') || this.cs.dest.has(word)) break
    }
    const taken = stop - this.at - 1 + (value === null ? 0 : 1)
    if (taken > 0) {
      this.takeValues(spelling, taken, value)
    } else {
      this.refuse('needs_value', spelling, spelling)
      this.at += 1
    }
  }

  /** Read a word that starts with one dash. */
  private readShort(word: string): void {
    const cs = this.cs
    if (this.program === 'xxd' && (word[1] === 'h' || word[1] === 'v')) {
      // xxd stops at the first help or version switch. In `-n -v`, -v was
      // already read as the value of -n.
      this.setBool(word.slice(0, 2))
      this.stopped = true
      return
    }
    if (NEGATIVE_NUMBER_OPERANDS.has(this.program) && NEGATIVE_NUMBER.test(word)) {
      this.takeOperand(word)
      this.endOfFlags = true
      return
    }
    if (cs.numericDest !== null && NUMERIC_SHORT.test(word)) {
      this.tape.push([cs.numericDest, word.slice(1)])
      this.flags[cs.numericDest] = word.slice(1)
      this.at += 1
      return
    }
    // A word the spec declares whole is that option, never a shorter one with
    // the rest attached as its value: pdftotext's -layout is not -l given
    // "ayout".
    const whole = cs.boolSpellings.has(word) || cs.valueSpellings.includes(word)
    if (this.readShortValue(word, whole)) return
    if (cs.boolSpellings.has(word)) this.readFlag(word)
    else this.readCluster(word, whole)
  }

  /**
   * Read a short option that takes a value, and say whether the word is one
   * with its value at hand. `whole` says the grammar declares the whole word.
   */
  private readShortValue(word: string, whole: boolean): boolean {
    const cs = this.cs
    if (!whole) {
      const spelling = cs.attachSpellings.find(
        (name) => word.startsWith(name) && word.length > name.length,
      )
      if (spelling !== undefined) {
        this.takeAttached(spelling, word.slice(spelling.length))
        return true
      }
    }
    for (const spelling of cs.valueSpellings) {
      if (word !== spelling && (whole || !word.startsWith(spelling))) continue
      const value = this.valueOnto(word.slice(spelling.length))
      const arity = cs.nargsByDest.get(cs.destOf(spelling))
      if (arity !== undefined) {
        this.takeFixed(spelling, arity, value)
        return true
      }
      if (value !== null) {
        this.takeAttached(spelling, value)
        return true
      }
      if (this.at + 1 < this.words.length) {
        this.takeNext(spelling)
        return true
      }
    }
    return false
  }

  /**
   * Read a word of several short options, or refuse the letter that is none.
   * `whole` says the grammar declares the whole word.
   */
  private readCluster(cluster: string, whole: boolean): void {
    const cs = this.cs
    let word = cluster
    const digits = DIGIT_OPTIONS.has(this.program) ? matchDigitCluster(word, cs) : null
    if (digits !== null && cs.numericDest !== null) {
      this.setBools(digits.bools)
      this.tape.push([cs.numericDest, digits.digits])
      Reflect.deleteProperty(this.flags, cs.numericDest)
      this.flags[cs.numericDest] = digits.digits
      if (digits.rest === null) {
        this.at += 1
        return
      }
      word = digits.rest
    }
    const letters = Array.from(word.slice(1), (letter) => `-${letter}`)
    if (
      letters.every((name) => cs.boolSpellings.has(name) && !cs.detachedOptionalSpellings.has(name))
    ) {
      this.setBools(letters)
      this.at += 1
      return
    }
    // A missing value leaves the exact option intact (xxd -cols).
    const mixed = whole ? null : matchMixedCluster(word, cs)
    if (mixed !== null && this.readMixedCluster(word, mixed)) return
    const needy = cs.valueSpellings.includes(word) ? word : (mixed?.valueFlag ?? null)
    // Git and unzip pass unknown words through, but a known switch at the end
    // of the line still requires its value.
    if (
      needy !== null &&
      (!this.dashedOperands || this.abbreviations !== undefined || this.program === 'unzip')
    ) {
      // getopt reads the cluster's letters in turn, so a program checking its
      // own options sees them first. GNU reports the flag character.
      if (mixed !== null) this.setBools(mixed.bools)
      this.refuse('needs_value', needy, needy.slice(1))
      this.at += 1
    } else if (
      this.dashedOperands ||
      (this.program === '' && !this.clap && NUMERIC_SHORT.test(word))
    ) {
      this.takeOperand(word)
    } else {
      this.refuseLetter(word)
    }
  }

  /**
   * Read a cluster that ends in an option with a value, and say whether the
   * value was at hand.
   */
  private readMixedCluster(
    word: string,
    cluster: NonNullable<ReturnType<typeof matchMixedCluster>>,
  ): boolean {
    const cs = this.cs
    const { bools, valueFlag, attached } = cluster
    if (
      this.abbreviations !== undefined &&
      valueFlag === '-n' &&
      cs.numericDest === '--max-count'
    ) {
      // Git's revision walker only reads -n at the start of a word.
      this.takeOperand(word)
      return true
    }
    const arity = cs.nargsByDest.get(cs.destOf(valueFlag))
    const following = this.words[this.at + 1]
    if (arity === undefined && attached === null) {
      if (
        cs.detachedOptionalSpellings.has(valueFlag) &&
        (following === undefined || !isValue(following))
      ) {
        this.setBools([...bools, valueFlag])
        this.at += 1
        return true
      }
      if (following === undefined) return false
    }
    this.setBools(bools)
    const value = this.valueOnto(attached ?? '')
    if (arity !== undefined) this.takeFixed(valueFlag, arity, value)
    else if (value !== null) this.takeAttached(valueFlag, value)
    else this.takeNext(valueFlag)
    return true
  }

  /**
   * Refuse the first letter of a cluster that is no option, which is what GNU
   * reports, not the word.
   */
  private refuseLetter(word: string): void {
    const cs = this.cs
    const letters = Array.from(word.slice(1))
    const found = letters.findIndex(
      (letter) => !cs.boolSpellings.has(`-${letter}`) && !cs.valueSpellings.includes(`-${letter}`),
    )
    const at = Math.max(found, 0)
    const bad = letters[at] ?? ''
    // The letters before it are read first, so jq's `-hx` is help and sort's
    // `-cCx` refuses `-cC`.
    this.setBools(
      letters
        .slice(0, at)
        .map((letter) => `-${letter}`)
        .filter((name) => cs.boolSpellings.has(name)),
    )
    this.refuse('invalid', `-${bad}`, bad)
    let rest = READS_PAST_REFUSAL.has(this.program) ? letters.slice(at + 1).join('') : ''
    // A dash inside a cluster is a letter getopt refuses too, never the start
    // of a long option (`du -y-`).
    while (rest.startsWith('-')) {
      this.refuse('invalid', '--', '-')
      rest = rest.slice(1)
    }
    if (rest !== '') this.unread = `-${rest}`
    else this.at += 1
  }

  /** Read a flag, or an option whose value may follow it as a word of its own. */
  private readFlag(spelling: string): void {
    const following = this.words[this.at + 1]
    if (
      this.cs.detachedOptionalSpellings.has(spelling) &&
      following !== undefined &&
      (isValue(following) ||
        (this.spec.usageStyle === UsageStyle.COBRA && spelling.startsWith('--')))
    ) {
      this.takeNext(spelling)
    } else {
      this.setBool(spelling)
      this.at += 1
    }
  }

  /** Keep an operand, where it stood and what it resolves against. */
  private takeOperand(word: string): void {
    this.rawArgs.push(word)
    this.rawIndices.push(this.origins[this.at] ?? -1)
    this.rawBases.push(this.base)
    if (this.tapesOperands) this.tape.push([OPERAND, word])
    this.at += 1
  }

  /** Take the next word as an option's value. */
  private takeNext(spelling: string): void {
    const value = this.words[this.at + 1] ?? ''
    const slot = this.origins[this.at + 1] ?? -1
    this.setValue(spelling, value)
    this.wordKinds[slot] = this.cs.kindOf.get(spelling) ?? null
    if (this.cs.destOf(spelling) === this.cs.baseDest) this.wordBases[slot] = this.base
    this.rebase(spelling, value)
    this.at += 2
  }

  /** Take the value typed onto an option's word. */
  private takeAttached(spelling: string, value: string): void {
    this.setValue(spelling, value)
    this.keepAttached(spelling, value, this.cs.kindOf.get(spelling) ?? null)
    this.rebase(spelling, value)
    this.at += 1
  }

  /**
   * Take a short option's values, or refuse a line that ends before the last
   * of them.
   */
  private takeFixed(spelling: string, arity: number, attached: string | null): void {
    if (this.at + arity - (attached === null ? 0 : 1) < this.words.length) {
      this.takeValues(spelling, arity, attached)
    } else {
      this.refuse('needs_value', spelling, spelling.slice(1))
      this.at += 1
    }
  }

  /**
   * Take a group of values, the words after the option and before them the one
   * typed onto it. `arity` counts the attached one.
   */
  private takeValues(spelling: string, arity: number, attached: string | null = null): void {
    const cs = this.cs
    const held = attached === null ? 0 : 1
    const after = this.at + 1
    const words = this.words.slice(after, after + arity - held)
    this.setValue(spelling, attached === null ? words : [attached, ...words])
    const kinds = cs.valueTypesByDest.get(cs.destOf(spelling))
    const kind = cs.kindOf.get(spelling) ?? 'str'
    for (const offset of words.keys()) {
      this.wordKinds[this.origins[after + offset] ?? -1] = kinds?.[offset + held] ?? kind
    }
    if (attached !== null) this.keepAttached(spelling, attached, kinds?.[0] ?? kind)
    this.at = after + words.length
  }

  /**
   * Keep a value typed onto its option word, with the option as typed and the
   * directory a PATH value resolves against: the operand base for the base
   * option itself (`-C a -Cb` is `a/b`), else the cwd, as a detached value of
   * the same option resolves.
   */
  private keepAttached(spelling: string, value: string, kind: ValueType | null): void {
    const cs = this.cs
    const slot = this.origins[this.at] ?? -1
    const word = this.argv[slot] ?? ''
    const typed =
      value !== '' && word.endsWith(value) ? word.slice(0, word.length - value.length) : word
    const moves = cs.baseDest !== null && cs.destOf(spelling) === cs.baseDest
    this.attached.push({
      slot,
      option: typed.endsWith('=') ? typed.slice(0, -1) : typed,
      value,
      base: moves ? this.base : this.cwd,
      kind,
    })
  }

  /**
   * The value typed onto a short option, one leading `=` dropped for a program
   * that reads `-x=VALUE` as `VALUE`; null where nothing follows the letter.
   */
  private valueOnto(value: string): string | null {
    if (value === '') return null
    return EQUALS_SHORT_VALUES.has(this.program) && value.startsWith('=') ? value.slice(1) : value
  }

  /**
   * Move the directory later operands resolve against. Only the spec's
   * declared operandBase option moves it, the way a chdir does: relative to
   * wherever the previous occurrence left it, so `-C d1 ... -C ../d2` lands in
   * d1/../d2. The resolved absolute path replaces the raw value in the flag
   * bag, so the later path-flag pass has nothing left to resolve.
   */
  private rebase(spelling: string, value: string): void {
    const dest = this.cs.baseDest
    if (dest === null || this.cs.destOf(spelling) !== dest) return
    this.base = resolvePath(value, this.base)
    const bag = this.flags[dest]
    // An accumulating option already appended the raw value; the resolved one
    // replaces it so nothing resolves it twice.
    if (Array.isArray(bag) && bag.length > 0) bag[bag.length - 1] = this.base
    else this.flags[dest] = this.base
  }

  /**
   * Record a value flag occurrence under its canonical dest. Both spellings of
   * one option land on the same key, so the last occurrence wins regardless of
   * spelling (GNU: `cp --update=all -u` is `--update=older`) and `multiple`
   * options accumulate in true command-line order (`sort -k1 --key=2` is
   * `[1, 2]`).
   *
   * Every value is checked the moment it is read, as GNU's getopt loop and
   * argparse's `type=` do, so `numfmt --to=bogus --to=si` is refused for
   * `bogus` although the bag keeps only `si`, and `--from=bad1 --to=bad2`
   * names `bad1`. Only what the environment or a default fills in afterwards
   * is checked after the scan.
   */
  private setValue(spelling: string, value: string | string[]): void {
    const flags = this.flags
    const name = this.cs.destOf(spelling)
    const stored = (typeof value === 'string' ? [value] : value).map((part) =>
      checkValue(this.refusals, this.cs, this.wordChoiceDests, name, part),
    )
    for (const part of stored) this.tape.push([name, part])
    if (this.cs.multipleDests.has(name)) {
      const previous = flags[name]
      if (Array.isArray(previous)) for (const part of stored) previous.push(part)
      else flags[name] = stored
    } else if (Array.isArray(value)) {
      flags[name] = stored
    } else {
      Reflect.deleteProperty(flags, name)
      flags[name] = stored[0] ?? ''
    }
  }

  /**
   * Record a boolean flag occurrence under its canonical dest. A count flag
   * accumulates occurrences into a number (`-vvv` and `-v -v -v` both land as
   * 3); every other boolean flag is sticky true.
   */
  private setBool(spelling: string): void {
    const flags = this.flags
    const name = this.cs.destOf(spelling)
    this.tape.push([name, true])
    if (this.cs.countDests.has(name)) {
      const counted = flags[name]
      flags[name] = typeof counted === 'number' ? counted + 1 : 1
    } else {
      Reflect.deleteProperty(flags, name)
      flags[name] = true
    }
  }

  private setBools(spellings: Iterable<string>): void {
    for (const spelling of spellings) this.setBool(spelling)
  }

  /**
   * Refuse an option, or leave it on the tape where a program that runs its
   * own option loop reports it. `word` is the option as that program names it,
   * `detail` what the refusal's own list holds of it.
   */
  private refuse(kind: string, word: string, detail: string): void {
    if (OWN_OPTION_LOOP.has(this.program)) {
      this.tape.push([REFUSED, word])
      return
    }
    const found = kind === 'needs_value' ? this.needsValueOptions : this.invalidOptions
    found.push(detail)
    this.refusals.refuse(kind)
  }
}

/**
 * Whether the word after an option with an optional value is that value: one
 * with no dash, a lone dash or a negative number.
 */
function isValue(word: string): boolean {
  return !word.startsWith('-') || word === '-' || NEGATIVE_NUMBER.test(word)
}

/** Clap's allow_negative_numbers requires a digit after the dash. */
function acceptsNegativeNumber(cs: CompiledSpec, spelling: string, value: string): boolean {
  if (value.startsWith('-.') || !FLOAT_VALUE.test(value)) return false
  return cs.options.some(
    (opt) => opt instanceof NegativeNumberArgument && opt.names.includes(spelling),
  )
}

/**
 * Match a getopt-style cluster of bool flags ending in a value flag, e.g. -ne
 * or -nepat. An optional-value short (getopt's `x::`) takes whatever follows
 * it in the cluster as its value, as getopt does, so `date -uIs` is `-u -Is`;
 * with nothing after it, it is one more bool flag. Null when any character is
 * unknown or no value flag ends the cluster.
 */
function matchMixedCluster(
  word: string,
  cs: CompiledSpec,
): { bools: string[]; valueFlag: string; attached: string | null } | null {
  const bools: string[] = []
  const letters = word.slice(1)
  for (let at = 0; at < letters.length; at += 1) {
    const name = `-${letters.charAt(at)}`
    const attached = letters.slice(at + 1) || null
    if (
      cs.detachedOptionalSpellings.has(name) ||
      (attached !== null && cs.attachSpellings.includes(name))
    ) {
      return { bools, valueFlag: name, attached }
    }
    if (cs.boolSpellings.has(name)) bools.push(name)
    else if (cs.valueSpellings.includes(name)) return { bools, valueFlag: name, attached }
    else return null
  }
  return null
}

// A cluster of bool flags and digit options (`-d10`). For a DIGIT_OPTIONS
// program the digits are option letters too, and getopt hands them over one
// at a time into one number: every digit of the word joins it, wherever it
// sits (`-1d0` is ten). A value option ends the cluster and takes the rest of
// the word, as getopt reads it (`grep -1m2` is `-1 -m2`): `rest` is that
// option and what follows it as a token of its own. Null when a character is
// neither or no digit is present.
function matchDigitCluster(
  tok: string,
  cs: CompiledSpec,
): { bools: string[]; digits: string; rest: string | null } | null {
  const bools: string[] = []
  let digits = ''
  const chars = tok.slice(1)
  for (let idx = 0; idx < chars.length; idx++) {
    const ch = chars[idx] ?? ''
    if (ch >= '0' && ch <= '9') digits += ch
    else if (cs.boolSpellings.has(`-${ch}`)) bools.push(`-${ch}`)
    else if (digits !== '' && cs.valueSpellings.includes(`-${ch}`))
      return { bools, digits, rest: `-${chars.slice(idx)}` }
    else return null
  }
  return digits === '' ? null : { bools, digits, rest: null }
}
