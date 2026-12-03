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

import { OPERAND_CONDITIONS, READ_FAILURES } from './constants.ts'
import { errorVirtualPath, fsError, fsStrerror, isUnopened, virtualOf } from './fs.ts'
import { posixPhrase } from './posix.ts'
import { encodeText } from '../shell/bytes.ts'
import { dropTrailingSegments, respellOne } from '../utils/path.ts'
import { quotesOperands, shellQuote, shellQuoteAlways } from '../utils/quote.ts'
import { rstripSlash } from '../utils/slash.ts'

// Re-spell a reported path the way its operand was typed. Backends name paths
// in virtual space, but a command quotes the operand as the user wrote it:
// `cd /data && mkdir -p f.txt/sub` reports 'f.txt', not '/data/f.txt'. The path
// an error names is the operand itself, an ancestor of it (mkdir -p blames the
// component of the chain it tripped on), or something under it, so all three
// are rebased onto rawPath. An absolute operand rebases to itself, which is why
// this is a no-op for most invocations. Mirrors Python's operand_spelling.
export function operandSpelling(
  path: string,
  operand: { virtual: string; rawPath?: string },
): string {
  const virtual = operand.virtual
  const raw = operand.rawPath ?? virtual
  if (raw === virtual) return path
  if (path === virtual) return raw
  const base = rstripSlash(virtual)
  if (path.startsWith(base + '/')) return respellOne(path, virtual, raw)
  const trimmed = rstripSlash(path)
  if (base.startsWith(trimmed + '/')) {
    return dropTrailingSegments(raw, segments(base).length - segments(trimmed).length)
  }
  return path
}

function segments(path: string): string[] {
  return path.split('/').filter((part) => part !== '')
}

const CANNOT_OPEN = 'cannot open {quoted} for reading: {strerror}'

// How a failed operand is worded by the commands that name the step that
// failed instead of printing `<cmd>: <name>: <strerror>`. An entry is
// [opening, reading]: the line for a name the command could not open, and
// for one it opened that then refused the read (READ_FAILURES). null keeps
// the plain line for that step, which is also the choice wherever the
// reference line drops the name (`base64: read error`, `fmt: read error`):
// mirage words a step that way only while it still says which operand
// failed. `{quoted}` is the name always quoted, `{shown}` quoted only when it
// needs it, `{bare}` as typed. Measured on debian:stable-slim, a directory
// read on tmpfs: overlayfs answers a directory's read with EINVAL, so a tac
// there says `read error: Invalid argument`. Mirrors Python's
// FAILURE_WORDING.
export const FAILURE_WORDING: ReadonlyMap<string, readonly [string | null, string | null]> =
  new Map([
    ['csplit', [CANNOT_OPEN, null]],
    ['date', [null, '{shown}: read error: {strerror}']],
    ['du', ['cannot access {quoted}: {strerror}', null]],
    ['find', ['{quoted}: {strerror}', '{quoted}: {strerror}']],
    ['fmt', [CANNOT_OPEN, null]],
    ['head', [CANNOT_OPEN, 'error reading {quoted}: {strerror}']],
    ['ls', ['cannot access {quoted}: {strerror}', null]],
    [
      'mkdir',
      [
        'cannot create directory {quoted}: {strerror}',
        'cannot create directory {quoted}: {strerror}',
      ],
    ],
    ['rev', ['cannot open {bare}: {strerror}', null]],
    ['rm', ['cannot remove {quoted}: {strerror}', 'cannot remove {quoted}: {strerror}']],
    ['rmdir', ['failed to remove {quoted}: {strerror}', 'failed to remove {quoted}: {strerror}']],
    ['sed', ["can't read {bare}: {strerror}", 'read error on {bare}: {strerror}']],
    ['split', [CANNOT_OPEN, null]],
    ['stat', ['cannot statx {quoted}: {strerror}', 'cannot statx {quoted}: {strerror}']],
    ['tac', ['failed to open {quoted} for reading: {strerror}', '{shown}: read error: {strerror}']],
    ['tail', [CANNOT_OPEN, 'error reading {quoted}: {strerror}']],
    ['touch', ['cannot touch {quoted}: {strerror}', 'cannot touch {quoted}: {strerror}']],
    [
      'truncate',
      [
        'cannot open {quoted} for writing: {strerror}',
        'cannot open {quoted} for writing: {strerror}',
      ],
    ],
    ['tsort', [null, '{shown}: read error: {strerror}']],
    ['uniq', [null, 'error reading {quoted}: {strerror}']],
    // xxd opened the name, so its failed read is perror's bare line.
    ['xxd', [null, '{strerror}']],
  ])

// How a command names standard input when a read of it fails, where that is
// not `-`: coreutils' quoted `standard input` and grep's label (coreutils
// 9.7, grep 3.11). Mirrors Python's STDIN_READ_NAMES.
export const STDIN_READ_NAMES: ReadonlyMap<string, string> = new Map([
  ['grep', '(standard input)'],
  ['head', 'standard input'],
  ['od', 'standard input'],
  ['tac', 'standard input'],
  ['tail', 'standard input'],
])

// What a command says when the standard input it read was never open
// (`<&-`): it closes the descriptor once done with it, and that close fails
// too. cat and fmt name the step, the rest the input (coreutils 9.7); a
// command missing here does not close what it read. Mirrors Python's
// CLOSED_STDIN_NAMES.
const CLOSED_STDIN_NAMES: ReadonlyMap<string, string> = new Map([
  ['b2sum', 'standard input'],
  ['cat', 'closing standard input'],
  ['cksum', 'standard input'],
  ['cut', '-'],
  ['expand', '-'],
  ['fmt', 'closing standard input'],
  ['fold', '-'],
  ['head', '-'],
  ['md5sum', 'standard input'],
  ['nl', '-'],
  ['od', 'standard input'],
  ['paste', '-'],
  ['sha1sum', 'standard input'],
  ['sha224sum', 'standard input'],
  ['sha256sum', 'standard input'],
  ['sha384sum', 'standard input'],
  ['sha512sum', 'standard input'],
  ['sum', 'standard input'],
  ['tac', '-'],
  ['tail', '-'],
  ['tee', 'standard input'],
  ['unexpand', '-'],
  ['wc', '-'],
])

/** The line a command prints when closing the standard input it read fails
 * because none was open, null for one that never closes it. Mirrors Python's
 * closed_stdin_line. */
export function closedStdinLine(cmdName: string): Uint8Array | null {
  const name = CLOSED_STDIN_NAMES.get(cmdName)
  if (name === undefined) return null
  return encodeText(`${cmdName}: ${name}: ${posixPhrase('EBADF')}\n`)
}

// How a command names the fstat it takes of standard input before reading
// it, which is the step that fails when none was open (`<&-`) (coreutils
// 9.7). Mirrors Python's UNOPENED_STEPS.
const UNOPENED_STEPS: ReadonlyMap<string, string> = new Map([['tail', 'cannot fstat']])

// The commands whose failed read of standard input keeps their wording with
// the name `-` (`uniq: error reading '-'`), and rev, which opens `-` as a
// name (`rev: cannot open -`). Mirrors Python's _WORDS_DASH.
const WORDS_DASH: ReadonlySet<string> = new Set(['rev', 'tsort', 'uniq', 'xxd'])

// The commands that read nothing but standard input, so a failed read of it
// names no operand and takes the reference line whole (coreutils 9.7).
// Mirrors Python's _STDIN_ONLY_STEPS.
const STDIN_ONLY_STEPS: ReadonlyMap<string, string> = new Map([
  ['numfmt', 'error reading input'],
  ['tee', 'read error'],
  ['tr', 'read error'],
])

// wc and du vet every name the way their --files0-from reader does, and
// refuse an empty one in these words before any open could answer ENOENT
// for it. Mirrors Python's ZERO_LENGTH_NAME.
export const ZERO_LENGTH_NAME = 'invalid zero-length file name'

const VETS_EMPTY_NAMES: ReadonlySet<string> = new Set(['du', 'wc'])

// The command's own template for this failure, null for the plain line: no
// entry, no template for the step, or standard input, whose `-` line is the
// one a command prints when it closes a stdin it could not read.
function stepWording(cmdName: string, label: string, code: string | undefined): string | null {
  const wording = FAILURE_WORDING.get(cmdName)
  if (wording === undefined || (label === '-' && !WORDS_DASH.has(cmdName))) return null
  return code !== undefined && READ_FAILURES.has(code) ? wording[1] : wording[0]
}

// The stderr line for one failed path operand, spelled as typed
// (PathSpec.rawPath). Byte-identical with the executor chokepoint and the
// Python fs_error_line. Used by read-family commands that keep processing
// remaining operands after one fails, where the caller holds the operand.
// A command in SHELL_QUOTED_COMMANDS reports the operand shell-quoted when
// it needs it ('*.txt'); every other command reports it bare. A command in FAILURE_WORDING says which step failed instead.
export function fsErrorLine(
  cmdName: string,
  path: string | { virtual: string; rawPath?: string },
  err: unknown,
): string {
  const code = (err as { code?: string }).code
  let typed = virtualOf(path)
  const strerror = fsStrerror(err)
  if (typed === '-' && code !== undefined && READ_FAILURES.has(code)) {
    const step = STDIN_ONLY_STEPS.get(cmdName)
    if (step !== undefined && strerror !== null) return `${cmdName}: ${step}: ${strerror}\n`
    typed = STDIN_READ_NAMES.get(cmdName) ?? typed
    const unopened = UNOPENED_STEPS.get(cmdName)
    if (unopened !== undefined && strerror !== null && isUnopened(err)) {
      return `${cmdName}: ${unopened} ${shellQuoteAlways(typed)}: ${strerror}\n`
    }
  }
  if (typed === '' && VETS_EMPTY_NAMES.has(cmdName)) return `${cmdName}: ${ZERO_LENGTH_NAME}\n`
  const template = stepWording(cmdName, typed, code)
  if (template !== null && strerror !== null) {
    // One pass, so a name that spells a placeholder is never substituted.
    const values: Record<string, string> = {
      quoted: shellQuoteAlways(typed),
      shown: shellQuote(typed),
      bare: typed,
      strerror,
    }
    const line = template.replace(/\{(quoted|shown|bare|strerror)\}/g, (_, key: string) => {
      return values[key] ?? ''
    })
    return `${cmdName}: ${line}\n`
  }
  const label = quotesOperands(cmdName) ? shellQuote(typed) : typed
  if (strerror !== null) return `${cmdName}: ${label}: ${strerror}\n`
  return `${cmdName}: ${label}\n`
}

// Re-say another command's failed-operand line in `cmdName`'s voice. A
// command that reads its operands through another one (the cross-mount
// stream strategy fetches each with cat) holds that command's rendered
// line, not the error. When the line is the fetch command's own
// fsErrorLine for `operand`, it is rendered again from the strerror it
// names, so the prefix, the quoting and the step wording are all the real
// command's; any other line only has its prefix swapped. Mirrors Python's
// revoice_fs_error_line.
export function revoiceFsErrorLine(
  line: string,
  fromCmd: string,
  cmdName: string,
  operand: string | { virtual: string; rawPath?: string },
): string {
  const prefix = `${fromCmd}: `
  if (!line.startsWith(prefix)) return line
  const strerror = line.slice(line.lastIndexOf(': ') + 2)
  const code = [...OPERAND_CONDITIONS].find((c) => posixPhrase(c) === strerror)
  if (code !== undefined) {
    const err = fsError(operand, code)
    if (fsErrorLine(fromCmd, operand, err) === `${line}\n`) {
      return fsErrorLine(cmdName, operand, err).replace(/\n$/, '')
    }
  }
  return `${cmdName}: ${line.slice(prefix.length)}`
}

// The chokepoint variant of fsErrorLine for callers that only hold the
// error, byte-identical with Python's format_fs_error: the path is
// recovered from the error and, when `paths` is supplied, rewritten to the
// as-typed spelling (PathSpec.rawPath) so a relative argument is reported
// as typed. Shared by the single-mount and cross-mount
// chokepoints; takes a structural shape to avoid importing PathSpec (no
// import cycle).
export function formatFsError(
  cmdName: string,
  err: unknown,
  paths?: readonly { virtual: string; rawPath: string }[],
): Uint8Array {
  const strerror = fsStrerror(err)
  const vpath = errorVirtualPath(err)
  // An entry below an operand, which a recursive command met, is named as
  // that operand typed plus the rest, the way GNU builds the name.
  const below = paths?.find((p) => vpath.startsWith(`${rstripSlash(p.virtual)}/`))
  const spelled =
    paths?.find((p) => p.virtual === vpath)?.rawPath ??
    (below === undefined ? vpath : respellOne(vpath, below.virtual, below.rawPath))
  let line: string
  if (strerror !== null) {
    line = fsErrorLine(cmdName, spelled, err)
  } else {
    // A message that already carries the `<cmd>: ` prefix (many generic
    // commands throw a fully formatted string, e.g. `uniq: invalid
    // count`) is emitted verbatim so the prefix is not doubled.
    const message = err instanceof Error ? err.message : String(err)
    line = message.startsWith(`${cmdName}: `) ? `${message}\n` : `${cmdName}: ${message}\n`
  }
  return encodeText(line)
}
