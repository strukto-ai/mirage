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

// The words Google's search sees, tried on real Gmail, Calendar and Drive. An
// amount is one word (`45.00`, and `1250` for 1,250), so a part of it finds
// nothing; any other punctuation parts words.
const WORD =
  /(?<![\p{L}\p{N}_])(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?![\p{L}\p{N}_])|[\p{L}\p{N}_]+/gu

function wordsOf(text: string): string[] {
  return (text.toLowerCase().match(WORD) ?? []).map((word) => word.replaceAll(',', ''))
}

// Whether `text` holds the words of `phrase` side by side, each whole. `same`
// says when a word of the text answers one asked for.
export function holdsPhrase(
  text: string,
  phrase: string,
  same: (held: string, asked: string) => boolean = (held, asked) => held === asked,
): boolean {
  const asked = wordsOf(phrase)
  const held = wordsOf(text)
  const here = (at: number): boolean =>
    asked.every((word, i) => {
      const one = held[at + i]
      return one !== undefined && same(one, word)
    })
  return asked.length === 0 || held.some((_, at) => here(at))
}

// The words of a search, a quoted phrase as one.
export function termsOf(query: string): string[] {
  return query.match(/"[^"]*"|\S+/gu) ?? []
}
