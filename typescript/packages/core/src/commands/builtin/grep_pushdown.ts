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

const SearchHints = z.object({
  texts: z.array(z.string()),
  whole_word: z.boolean(),
  ignore_case: z.boolean(),
})
const HINTS = z.object({ grouped: SearchHints.nullable(), legacy: SearchHints.nullable() })
const DEC = new TextDecoder()
export type SearchHints = z.infer<typeof SearchHints>
export type CompiledHints = z.infer<typeof HINTS>

/** Read the command's candidate hints before its first file begins. */
export function compiledHints(stream: OpenStream): CompiledHints {
  return HINTS.parse(JSON.parse(DEC.decode(stream.metadata())))
}

/** Keep a literal query from git grep or ast-grep only if every term fits. */
export function searchTerms(needles: readonly string[] | null): readonly string[] | null {
  return needles === null || needles.some((n) => n.length < 3) ? null : needles
}
