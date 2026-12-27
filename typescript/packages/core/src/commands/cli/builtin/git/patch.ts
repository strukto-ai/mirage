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

import pako from 'pako'
import { decodeText, encodeText } from '../../../../shell/bytes.ts'
import { FUNCNAME_START, GIT_SPACE, GITLINK_MODE } from './constants.ts'
import { groupOpcodes, lineOpcodes, type Opcode } from './opcodes.ts'
import { quotePath } from './render.ts'
import { readBlobBytes, type Abbreviator, type Repo } from './repo.ts'
import type { Cut } from './format.ts'
import { readable } from './seen.ts'
import { BINARY_SNIFF, gitlinkLine } from './summary.ts'
import type { TreeEntry } from './tree.ts'

export const HUNK_CONTEXT = 3
const FUNCNAME_BYTES = 80
const HUNK_HEADER_BYTES = 128
export const OID_HEX = 40
export const DEV_NULL = '/dev/null'
// How many bytes a line of a binary patch holds, and the letter that says how
// many of them it has.
const BINARY_LINE = 52
const LINE_LENGTHS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const BASE85 =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~'

/** An entry's bytes: a blob's contents, a submodule's commit line, empty for a missing side. */
export async function blobData(repo: Repo, entry: TreeEntry | null): Promise<Uint8Array> {
  if (!entry) return new Uint8Array()
  if (entry.mode === GITLINK_MODE) return gitlinkLine(entry.oid)
  readable(repo, entry.oid)
  return readBlobBytes(repo, entry.oid)
}

/** A blob's lines, each keeping its newline, as xdiff splits them. */
export function byteLines(data: Uint8Array): string[] {
  const text = decodeText(data)
  return text === '' ? [] : text.split(/(?<=\n)/)
}

/**
 * The object id an entry's side names: zeros for a missing side, and a
 * gitlink's commit without the `-dirty` its work tree adds.
 */
export function entryId(entry: TreeEntry | null): string {
  return entry === null ? '0'.repeat(OID_HEX) : entry.oid.replace(/-dirty$/, '')
}

/** An entry's object id as it prints at `width`, zeros for a missing side. */
export function shortOid(entry: TreeEntry | null, width: number, cut: Cut): string {
  return cut(entryId(entry), width)
}

/** Bytes in the base 85 a binary patch spells them in, the last four padded. */
function base85(data: Uint8Array): string {
  let out = ''
  for (let at = 0; at < data.length; at += 4) {
    let word = 0
    for (let i = 0; i < 4; i++) word = word * 256 + (data[at + i] ?? 0)
    let group = ''
    for (let i = 0; i < 5; i++) {
      group = BASE85.charAt(word % 85) + group
      word = Math.floor(word / 85)
    }
    out += group
  }
  return out
}

/**
 * One side of a binary patch: its size, then its deflated bytes, 52 to a line
 * behind the letter that counts them.
 */
function literal(data: Uint8Array): string {
  const packed = pako.deflate(data, { level: 1 })
  let out = `literal ${String(data.length)}\n`
  for (let at = 0; at < packed.length; at += BINARY_LINE) {
    const part = packed.subarray(at, at + BINARY_LINE)
    out += LINE_LENGTHS.charAt(part.length - 1) + base85(part) + '\n'
  }
  return out
}

/**
 * One path's patch, headers and hunks, as git diff prints it. A change between
 * a file and a symlink is split into a deletion and a creation, the two patches
 * git diff prints for a type change. A `---` or `+++` label holding a space
 * ends in a tab, so a patch tool can tell where the name stops. With `binary`
 * (`--binary`) a binary patch holds both sides whole, where git writes the
 * shorter of that and a delta between them; `git apply` reads either.
 */
export async function filePatch(
  repo: Repo,
  ids: Abbreviator,
  path: string,
  oldPath: string,
  before: TreeEntry | null,
  after: TreeEntry | null,
  score: number | null,
  width: number,
  fully = true,
  count = HUNK_CONTEXT,
  functionContext = false,
  forceText = false,
  prefixes: readonly [string, string] = ['a/', 'b/'],
  ignore = '',
  binary = false,
): Promise<string> {
  if (before && after && before.mode.slice(0, 3) !== after.mode.slice(0, 3)) {
    const rest = [
      score,
      width,
      fully,
      count,
      functionContext,
      forceText,
      prefixes,
      ignore,
      binary,
    ] as const
    return (
      (await filePatch(repo, ids, oldPath, oldPath, before, null, ...rest)) +
      (await filePatch(repo, ids, path, path, null, after, ...rest))
    )
  }
  // Only `--no-index` names an absolute path; its slash is dropped here.
  const source = quotePath(prefixes[0] + oldPath.replace(/^\//, ''), false, fully),
    target = quotePath(prefixes[1] + path.replace(/^\//, ''), false, fully)
  const head = [`diff --git ${source} ${target}`]
  if (!before && after) head.push(`new file mode ${after.mode}`)
  else if (!after && before) head.push(`deleted file mode ${before.mode}`)
  else if (before && after && before.mode !== after.mode)
    head.push(`old mode ${before.mode}`, `new mode ${after.mode}`)
  if (score !== null)
    head.push(
      `similarity index ${String(score)}%`,
      `rename from ${quotePath(oldPath, false, fully)}`,
      `rename to ${quotePath(path, false, fully)}`,
    )
  if (before && before.oid === after?.oid) return text(head)
  const old = await blobData(repo, before),
    fresh = await blobData(repo, after)
  const opaque = [old, fresh].some((data) => data.subarray(0, BINARY_SNIFF).includes(0))
  if (binary && opaque) width = OID_HEX
  // A gitlink whose repository only has changes of its own records the same
  // commit, and git names no ids for it.
  if (!(before?.mode === GITLINK_MODE && after !== null && entryId(before) === entryId(after))) {
    await ids.learn(width < OID_HEX ? [entryId(before), entryId(after)] : [])
    head.push(
      `index ${shortOid(before, width, ids.cut)}..${shortOid(after, width, ids.cut)}` +
        (before && before.mode === after?.mode ? ` ${after.mode}` : ''),
    )
  }
  const from = before ? source : DEV_NULL,
    to = after ? target : DEV_NULL
  if (opaque && !forceText)
    return binary
      ? `${text([...head, 'GIT binary patch'])}${literal(fresh)}\n${literal(old)}\n`
      : text([...head, `Binary files ${from} and ${to} differ`])
  const body = hunks(byteLines(old), byteLines(fresh), count, functionContext, ignore)
  if (ignore && !body && before && before.mode === after?.mode && score === null) return ''
  return (
    text(body ? [...head, `--- ${from}${labelTab(from)}`, `+++ ${to}${labelTab(to)}`] : head) + body
  )
}

/** The tab git puts after a `---`/`+++` label holding a space. */
function labelTab(label: string): string {
  return label.includes(' ') ? '\t' : ''
}

function text(rows: readonly string[]): string {
  return rows.map((row) => row + '\n').join('')
}

/**
 * The `@@` hunks of a two-way patch, as git diff prints them. Each
 * header carries the nearest earlier line of the old side that starts with a
 * letter, `_` or `$` (git's default funcname), and keeps the previous hunk's
 * when none lies between the two.
 */
function hunks(
  old: readonly string[],
  fresh: readonly string[],
  count: number,
  functionContext = false,
  ignore = '',
): string {
  const out: string[] = []
  let context = ''
  let searched = -1
  const codes = lineOpcodes(old, fresh, ignore)
  const groups = groupOpcodes(codes, count)
  for (const group of functionContext ? functionGroups(old, codes, groups) : groups) {
    const first = group[0],
      last = group.at(-1)
    if (first === undefined || last === undefined) continue
    const start = first[1]
    for (let k = start - 1; k > searched; k--) {
      const line = old[k] ?? ''
      if (FUNCNAME_START.test(line)) {
        const bytes = encodeText(line).subarray(0, FUNCNAME_BYTES)
        let end = bytes.length
        while (end > 0 && GIT_SPACE.has(bytes[end - 1] ?? 0)) end--
        context = decodeText(wholeChars(bytes.subarray(0, end)))
        break
      }
    }
    searched = start - 1
    let header = `@@ -${span(start, last[2])} +${span(first[3], last[4])} @@`
    if (context) {
      const room = HUNK_HEADER_BYTES - encodeText(header).length - 2
      header += ' ' + decodeText(encodeText(context).subarray(0, room))
    }
    out.push(header + '\n')
    for (const [tag, i1, i2, j1, j2] of group) {
      if (tag === 'equal') {
        for (const line of fresh.slice(j1, j2)) out.push(hunkLine(' ', line))
        continue
      }
      for (const line of old.slice(i1, i2)) out.push(hunkLine('-', line))
      for (const line of fresh.slice(j1, j2)) out.push(hunkLine('+', line))
    }
  }
  return out.join('')
}

/**
 * `data` without the UTF-8 sequence its end cuts short, as git trims a hunk
 * header's function name once it has cut it to 80 bytes and dropped the
 * trailing blanks (git 2.47.3), a lone lead byte included. Mirrors Python's
 * `whole_chars`.
 */
export function wholeChars(data: Uint8Array): Uint8Array {
  for (let back = 1; back <= Math.min(4, data.length); back++) {
    const byte = data[data.length - back] ?? 0
    if (byte < 0x80) return data
    if (byte >= 0xc0) {
      const need = byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4
      return back >= need ? data : data.subarray(0, data.length - back)
    }
  }
  return data
}

function span(start: number, stop: number): string {
  if (stop - start === 1) return String(start + 1)
  return `${String(stop > start ? start + 1 : start)},${String(stop - start)}`
}

function hunkLine(marker: string, line: string): string {
  return line.endsWith('\n') ? marker + line : `${marker}${line}\n\\ No newline at end of file\n`
}

/** Widen to Git's default function boundaries (Git 2.47.3 Debian / 2.50.1). */
function functionGroups(
  old: readonly string[],
  codes: readonly Opcode[],
  groups: readonly Opcode[][],
): Opcode[][] {
  const boundaries = old.flatMap((line, i) => (FUNCNAME_START.test(line) ? [i] : []))
  const ranges: [number, number][] = []
  for (const group of groups) {
    const changes = group.filter((code) => code[0] !== 'equal')
    const first = changes[0],
      last = changes.at(-1)
    if (!first || !last || !group[0] || !group.at(-1)) continue
    const start = Math.min(group[0][1], boundaries.filter((i) => i <= first[1]).at(-1) ?? 0)
    let end = boundaries.find((i) => i >= Math.max(last[2], last[1] + 1)) ?? old.length
    while (end < old.length && end > last[2] && !(old[end - 1] ?? '').trim()) end--
    end = Math.max(end, group.at(-1)?.[2] ?? end)
    const previous = ranges.at(-1)
    if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end)
    else ranges.push([start, end])
  }
  return ranges.map(([start, end]) =>
    codes.flatMap(([tag, i1, i2, j1, j2]): Opcode[] => {
      if (tag === 'equal') {
        const lo = Math.max(start, i1),
          hi = Math.min(end, i2)
        return lo < hi ? [[tag, lo, hi, j1 + lo - i1, j1 + hi - i1]] : []
      }
      return i1 <= end && i2 >= start ? [[tag, i1, i2, j1, j2]] : []
    }),
  )
}
