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
import type { Requirement, ReaddirFn, ReadStreamFn, StatFn } from '../../types.ts'
import type { GrepFlags } from './grep_binary.ts'
import type { RgFlags } from './rg_search.ts'

const SearchHints = z.object({
  texts: z.array(z.string()),
  whole_word: z.boolean(),
  ignore_case: z.boolean(),
})
const requirement: z.ZodType<Requirement> = z.lazy(() =>
  z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('substring'), text: z.string() }),
      z.object({ kind: z.literal('folded-substring'), text: z.string() }),
      z.object({ kind: z.literal('all-of'), parts: z.array(requirement).readonly() }),
      z.object({ kind: z.literal('any-of'), parts: z.array(requirement).readonly() }),
    ])
    .readonly(),
)
const HINTS = z.object({
  requires: requirement.nullish(),
  grouped: SearchHints.nullable(),
  legacy: SearchHints.nullable(),
})
const DEC = new TextDecoder()
export type SearchHints = z.infer<typeof SearchHints>
export type CompiledHints = z.infer<typeof HINTS>

export type SearchLookup = 'none' | 'legacy' | 'grouped'

export interface SearchInputs {
  readonly read: ReadStreamFn
  readonly readdir: ReaddirFn
  readonly stat: StatFn
  readonly refusedOperands: ReadonlySet<string>
}

/** Select readers from the compiled query without sharing its stream. */
export interface SearchBinding {
  readonly lookup: SearchLookup
  readonly inputs: (
    flags: GrepFlags | RgFlags,
    hints: CompiledHints | null,
    fixedPattern: string | null,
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
