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

import * as z from 'zod'

import type { OpenStream } from '../../rs/stream.ts'
import {
  type PathSpec,
  type ReaddirFn,
  type ReadStreamFn,
  SearchMode,
  SearchSyntax,
  type StatFn,
} from '../../types.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import type { NextReads } from './look_ahead.ts'
import type { GrepFlags } from './grep_binary.ts'
import type { IgnoreRules } from './rg_glob.ts'
import type { RgFlags } from './rg_search.ts'
import { RegexSyntax } from './types.ts'

const SearchHints = z.object({
  texts: z.array(z.string()),
  whole_word: z.boolean(),
  ignore_case: z.boolean(),
})
const HINTS = z.object({
  grouped: SearchHints.nullable(),
  containing: SearchHints.nullable(),
  outer_ignore_case: z.boolean().nullish(),
})
const DEC = new TextDecoder()
export type SearchHints = z.infer<typeof SearchHints>
export type CompiledHints = z.infer<typeof HINTS>

export type SearchLookup = 'none' | 'containing' | 'grouped'

export interface SearchOriginals {
  readonly patterns: readonly string[]
  readonly syntax: SearchSyntax
  readonly modes: readonly SearchMode[]
}

function originals(
  patterns: readonly string[],
  syntax: SearchSyntax,
  modes: readonly [mode: SearchMode, on: boolean][],
): SearchOriginals {
  return {
    patterns: Object.freeze(patterns),
    syntax,
    modes: Object.freeze(
      modes
        .filter(([, on]) => on)
        .map(([mode]) => mode)
        .sort(compareCodePoints),
    ),
  }
}

export function grepOriginals(
  patterns: readonly string[] | null,
  f: GrepFlags,
  utf8: boolean,
): SearchOriginals | null {
  if (patterns === null || f.syntax === RegexSyntax.PERL) return null
  const syntax = f.fixedString
    ? SearchSyntax.GREP_FIXED
    : f.syntax === RegexSyntax.EXTENDED
      ? SearchSyntax.GREP_EXTENDED
      : SearchSyntax.GREP_BASIC
  return originals(patterns, syntax, [
    [SearchMode.BYTES, !utf8],
    [SearchMode.INSENSITIVE, f.ignoreCase],
    [SearchMode.LINE, f.lineRegexp],
    [SearchMode.WORD, f.wholeWord && !f.lineRegexp],
    [SearchMode.NUL_RECORDS, f.nullData === true],
    [SearchMode.TEXT, !f.nullData && f.binaryMode === 'text'],
    [SearchMode.SKIP_BINARY, !f.nullData && f.binaryMode === 'without-match'],
  ])
}

export function rgOriginals(
  patterns: readonly string[] | null,
  f: RgFlags,
  outerIgnoreCase: boolean | null,
): SearchOriginals | null {
  if (patterns === null || outerIgnoreCase === null) return null
  return originals(patterns, f.fixedString ? SearchSyntax.RIPGREP_FIXED : SearchSyntax.RIPGREP, [
    [SearchMode.BYTES, !f.unicode],
    [SearchMode.INSENSITIVE, outerIgnoreCase],
    [SearchMode.LINE, f.lineRegexp],
    [SearchMode.WORD, f.wholeWord],
    [SearchMode.MULTILINE, f.multiline === true],
    [SearchMode.DOTALL, f.multiline === true && f.multilineDotall === true],
    [SearchMode.CRLF, f.crlf === true],
    [SearchMode.NUL_RECORDS, f.nullData],
    [SearchMode.TEXT, !f.nullData && f.text],
    [SearchMode.BINARY, !(f.nullData || f.text) && f.binary],
    [SearchMode.NO_BOM, f.encoding === 'none'],
  ])
}

/** The folders below an operand, listed from a search index's pages. */
export interface FolderListing {
  /** A folder's entries, as the pages reach them. */
  children(folder: string): AsyncIterable<string>
  /** The names in a folder up to `last` that the page at hand knows, before its first entry. */
  namesUpTo(folder: string, last: string): Promise<readonly string[]>
}

/**
 * How a message names a folder operand: as typed, or `.` where the line named
 * none. A typed empty path, which names no file, stays empty.
 */
export function folderName(folder: PathSpec): string {
  return folder.rawPath === '' && folder.walkError === null ? '.' : folder.rawPath
}

/** Its mount refused the search or its index failed: report `message` and go on. */
export interface FolderRefused {
  readonly kind: 'refused'
  readonly message: string
}

/** Only an index may search it, by its mount's walk limit, and none did. */
export interface FolderOverLimit {
  readonly kind: 'overLimit'
}

/** Walk it, as a search index's pages list it, or with `readdir` where `listing` is null. */
export interface FolderWalk {
  readonly kind: 'walk'
  readonly listing: FolderListing | null
}

/** What a walk does with a folder operand. */
export type FolderSearch = FolderRefused | FolderOverLimit | FolderWalk

/** Takes a walk into a folder operand, leaves the one before and answers what to do there. */
export type EnterFolder = (folder: string) => Promise<FolderSearch>

/** Lists every operand with `readdir`. */
export const listFolder: EnterFolder = () => Promise.resolve({ kind: 'walk', listing: null })

/** What a grep or rg walk reads through once its search is bound. Mirrors Python's `SearchInputs`. */
export interface SearchInputs {
  readonly read: ReadStreamFn
  readonly readdir: ReaddirFn
  readonly stat: StatFn
  readonly enter: EnterFolder
  /**
   * What is known of a folder operand without entering it: refused, over the
   * limit, or null where it is not settled yet or is to be walked.
   */
  readonly settled: (folder: string) => FolderSearch | null
  /** Whole bytes for a read outside the pattern matcher, admitted again. */
  readonly retainedRead?: ((path: PathSpec) => Promise<Uint8Array | null>) | undefined
  /**
   * The listing and stat of every file, where `readdir` names only the files
   * a search index found; absent where it names them all.
   */
  readonly unpruned?: readonly [ReaddirFn, StatFn] | undefined
  /** Where the walk names the files it reads next; absent where none is read ahead. */
  readonly next?: NextReads | undefined
}

/** Select readers and lend the matcher while checking an ordered prefix. */
export interface SearchBinding {
  readonly lookup: SearchLookup
  readonly inputs: (
    flags: GrepFlags | RgFlags,
    hints: CompiledHints | null,
    fixedPattern: string | null,
    originals: SearchOriginals | null,
    stream: OpenStream | null,
    ignores: IgnoreRules | null,
  ) => Promise<SearchInputs>
}

/** Read the command's candidate hints before its first file begins. */
export function compiledHints(stream: OpenStream): CompiledHints {
  return HINTS.parse(JSON.parse(DEC.decode(stream.metadata())))
}

/** Keep a literal query from git grep or ast-grep only if every term fits. */
export function searchTerms(needles: readonly string[] | null): readonly string[] | null {
  return needles === null || needles.some((n) => n.length < 3) ? null : needles
}
