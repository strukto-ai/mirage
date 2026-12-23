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

import { DatabaseSync } from 'node:sqlite'

// A word a provider's search tokenizes as grep -w does: ASCII letters and
// digits, with sentence punctuation around them at most.
const PLAIN_WORD = /^[.,;:!?"'()[\]]*[A-Za-z0-9]+[.,;:!?"'()[\]]*$/

// The plain words of `text`, joined by spaces. Linear's and Trello's search can
// miss a word inside a link or another token that is not a plain word (probed
// on the real APIs), so their sims search only these and never find such a
// word.
export function plainWords(text: string): string {
  return text
    .split(/\s+/)
    .filter((word) => PLAIN_WORD.test(word))
    .join(' ')
}

const STEMS = new Map<string, string>()
let stemmer: DatabaseSync | undefined

// A word's English stem, as SQLite's Porter tokenizer writes it.
export function stem(word: string): string {
  const known = STEMS.get(word)
  if (known !== undefined) return known
  if (stemmer === undefined) {
    stemmer = new DatabaseSync(':memory:')
    stemmer.exec("CREATE VIRTUAL TABLE Word USING fts5(text, tokenize = 'porter unicode61')")
    stemmer.exec("CREATE VIRTUAL TABLE Stem USING fts5vocab(Word, 'row')")
  }
  stemmer.prepare('INSERT INTO Word (text) VALUES (?)').run(word)
  const found = stemmer.prepare('SELECT term FROM Stem').get()?.term
  stemmer.exec('DELETE FROM Word')
  const out = typeof found === 'string' ? found : word
  STEMS.set(word, out)
  return out
}

function spaced(text: string, form: (word: string) => string): string {
  return ` ${(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map(form).join(' ')} `
}

// Whether `text` holds the words of `phrase` side by side, in any case: Gmail
// and Slack match whole words, never part of one. `form` is what two words are
// compared by, the word itself unless given.
export function holdsWords(
  text: string,
  phrase: string,
  form: (word: string) => string = (word) => word,
): boolean {
  const wanted = spaced(phrase, form)
  return wanted.trim() === '' || spaced(text, form).includes(wanted)
}

// Whether `text` holds `query` as whole words. Box, Dropbox and OneDrive index
// content that way, so `foo` never matches `foobar`. Modelling it is what lets
// the battery prove a grep or rg push-down cannot silently drop a substring
// match; a sim that matched substrings would agree with a full scan and test
// nothing. A name is still matched by substring: an extra hit there only
// over-fetches, and the local scan filters it.
export function wholeWordHit(query: string, text: string): boolean {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(text)
}
