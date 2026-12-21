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

// Refusal wording and exit codes from Info-ZIP UnZip 6.00 (Info-ZIP
// license; see licenses/third_party/info-zip.txt).

import type { util } from 'zod'
import { specOf } from '../../spec/builtins.ts'
import { OPERAND } from '../../spec/constants.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { helpPage, versionLine } from '../../spec/standard.ts'
import { UsageError } from '../../errors.ts'
import { isEntryError } from '../../../errors/classify.ts'
import { PolicyError } from '../../../policy/errors.ts'
import { IOResult } from '../../../io/types.ts'
import { LineFacts, type PathSpec } from '../../../types.ts'
import { byteView } from '../../../shell/bytes.ts'
import { rstripSlash } from '../../../utils/slash.ts'
import { getLogger } from '../../../utils/log.ts'
import type { CommandFnResult, Context } from '../../config.ts'
import { extractDest } from './archive/extract.ts'
import { isStdin } from '../utils/stream.ts'
import { StreamHost, hostedStream } from '../utils/stream_host.ts'
import { rstripNewlines } from '../../../utils/text.ts'

const ENC = new TextEncoder()
const logger = getLogger('mirage.commands.builtin.generic.unzip')
// Info-ZIP answers an option it does not know with its usage block and exit
// 10; -1, -2, -s, -m and -h are zipinfo's letters and mean nothing to unzip
// proper (Info-ZIP's `unzip -h` is its help screen).
const USAGE_EXIT = 10
const ZIPINFO_LETTERS = ['1', '2', 's', 'm', 'h'] as const
// The letters mirage-rs reads, by the flag each one is.
const LETTERS: Record<string, string> = {
  l: 'args_l',
  v: 'v',
  t: 't',
  p: 'p',
  c: 'c',
  Z: 'Z',
  '1': 'args_1',
  '2': '2',
  s: 's',
  m: 'm',
  h: 'h',
  o: 'o',
  n: 'n',
  j: 'j',
  u: 'u',
  f: 'f',
  z: 'z',
  C: 'C',
}

// The flags unzip reads, parsed once. Mirrors unzip.py's UnzipFlags.
interface UnzipFlags {
  readonly letters: Readonly<Record<string, boolean>>
  readonly quiet: number
  readonly dest: PathSpec | null
  readonly typed: boolean
  readonly textMode: number
  readonly lower: number
}

function parseFlags(fl: FlagView): UnzipFlags {
  return {
    letters: Object.freeze(
      Object.fromEntries(
        Object.entries(LETTERS).map(([letter, flag]) => [letter, fl.asBool(flag)]),
      ),
    ),
    // Only none, -q and -qq differ; mirage-rs takes a byte.
    quiet: Math.min(fl.asInt('q', 0), 2),
    dest: fl.asPath('d') ?? null,
    typed: fl.raw('d') !== undefined,
    textMode: Math.min(fl.asInt('a', 0), 2),
    lower: Math.min(fl.asInt('L', 0), 2),
  }
}

/**
 * After the archive, -x starts an exclusion list. A destination ends a
 * list already underway, but can precede all the patterns. An empty
 * filter still requests a filtered summary, as a literal wildcard would.
 * Direct callers supply exclusions as a list. Mirrors Python's _patterns.
 */
function patterns(fl: FlagView, texts: readonly string[]): [readonly string[], readonly string[]] {
  if (!fl.asBool('x') && (texts.length === 0 || fl.raw('d') === undefined)) {
    return [texts, fl.asList('x')]
  }
  let memberEnd: number | undefined
  let start: number | undefined
  let index = -1
  for (const [name] of fl.occurrences('x', 'd', OPERAND)) {
    if (name === OPERAND) {
      index += 1
    } else if (name === 'x' && index >= 0) {
      start = index
    } else if (name === 'd') {
      if (start !== undefined) break
      if (index > 0) memberEnd = index
    }
  }
  if (start === undefined && memberEnd === undefined) return [texts, fl.asList('x')]
  const members = index === 0 ? ['*'] : texts.slice(0, memberEnd ?? start)
  return [members, start === undefined ? [] : texts.slice(start, index)]
}

/**
 * mirage's unzip usage, from its `Usage:` line on: Info-ZIP answers a bare
 * line, and a line whose options it cannot read, with its usage block and no
 * message of its own. Mirrors Python's _usage_block.
 */
function usageBlock(): string {
  const page = helpPage('unzip', specOf('unzip'))
  return rstripNewlines(page.slice(page.indexOf('Usage: ')))
}

/**
 * List, test, pipe or extract an archive through mirage-rs's unzip, which
 * can list through versioned byte ranges and writes each member where -d
 * or the working directory says, on whichever mount owns it. Mirrors unzip.py.
 */
export async function unzipGeneric(
  paths: PathSpec[],
  members: readonly string[],
  ctx: Context,
  stream: (p: PathSpec, offset?: number, size?: number | null) => AsyncIterable<Uint8Array>,
  sized?: (p: PathSpec) => Promise<number | null>,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, specOf('unzip'))
  const flags = parseFlags(fl)
  const { letters, dest } = flags
  const archive = paths[0]
  if (archive === undefined) {
    // Info-ZIP answers -v without an archive with its version banner, and
    // mirage's version line is that banner here.
    if (letters.v === true) return [ENC.encode(versionLine('unzip')), new IOResult()]
    const typed =
      Object.values(letters).some((on) => on) ||
      dest !== null ||
      flags.quiet > 0 ||
      fl.raw('x') !== undefined
    if (!typed) {
      return [ENC.encode(`${usageBlock()}\n`), new IOResult()]
    }
    throw new UsageError(usageBlock(), USAGE_EXIT)
  }
  // Info-ZIP reads every dash word before the archive as options, so one
  // that reached here held a letter it does not know.
  if (archive.rawPath.startsWith('-')) throw new UsageError(usageBlock(), USAGE_EXIT)
  if (letters.Z !== true) {
    if (letters.c && (letters.f || letters.t || letters.u)) {
      throw new UsageError(usageBlock(), USAGE_EXIT)
    }
    for (const letter of ZIPINFO_LETTERS) {
      if (letters[letter] === true)
        throw new UsageError(`unzip: -${letter} is a ZipInfo option and needs -Z`, USAGE_EXIT)
    }
  }
  const [chosen, excludes] = patterns(fl, members)
  const config: Record<string, util.JSONType> = {
    archive: byteView(archive.rawPath),
    members: chosen.map((member) => byteView(member)),
    excludes: excludes.map((pattern) => byteView(pattern)),
    base: byteView(rstripSlash(extractDest(dest, ctx.cwd.virtual))),
    q: flags.quiet,
    a: flags.textMode,
    L: flags.lower,
    ...letters,
  }
  if (flags.typed) config.dest = byteView(dest?.rawPath ?? '')

  let versionedArchiveSize: number | null = null
  if (
    sized !== undefined &&
    (letters.l || letters.v) &&
    !(letters.t || letters.p || letters.c) &&
    !isStdin(archive, false)
  ) {
    try {
      versionedArchiveSize = await sized(archive)
    } catch (error) {
      if (error instanceof PolicyError || !isEntryError(error)) throw error
      logger.debug?.('unzip: archive size unavailable for a ranged read')
    }
  }
  if (
    versionedArchiveSize !== null &&
    Number.isSafeInteger(versionedArchiveSize) &&
    versionedArchiveSize >= 0
  ) {
    config.versioned_archive_size = versionedArchiveSize
  }
  const host = new StreamHost(
    [archive],
    stream,
    ctx,
    false,
    '',
    undefined,
    false,
    config.versioned_archive_size === undefined
      ? undefined
      : () => Promise.resolve(versionedArchiveSize),
  )
  const io = new IOResult()
  return [hostedStream('unzip', config, host, io, ctx.signal), io]
}

/**
 * An unzip line writes unless it lists, tests or pipes (`-l`, `-t`, `-v`,
 * `-p`, `-c`, `-Z`). Mirrors Python's `facts`.
 */
export function facts(fl: FlagView, _operands: readonly (string | PathSpec)[]): LineFacts {
  return new LineFacts({
    writes: !['args_l', 't', 'v', 'p', 'c', 'Z'].some(fl.asBool.bind(fl)),
  })
}
