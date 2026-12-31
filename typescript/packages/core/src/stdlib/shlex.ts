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

const SPACE = ' \t\r\n'

/**
 * The words of a command line, as `shlex.split(line)`: cut at white space,
 * quotes removed and what they hold kept whole, an empty pair a word of its
 * own. A backslash takes the next character as it is; between double quotes
 * only before a double quote or another backslash.
 *
 * @throws Error for a quote that never closes or a backslash that ends the line
 */
export function shlexSplit(line: string): string[] {
  const words: string[] = []
  let word: string | null = null
  let quote = ''
  for (let at = 0; at < line.length; at++) {
    const char = line.charAt(at)
    if (char === '\\' && quote !== "'") {
      at += 1
      if (at === line.length) throw new Error('No escaped character')
      const next = line.charAt(at)
      const kept = quote === '"' && next !== '"' && next !== '\\'
      word = (word ?? '') + (kept ? char : '') + next
    } else if (quote !== '') {
      if (char === quote) quote = ''
      else word = (word ?? '') + char
    } else if (char === "'" || char === '"') {
      quote = char
      word ??= ''
    } else if (SPACE.includes(char)) {
      if (word !== null) words.push(word)
      word = null
    } else {
      word = (word ?? '') + char
    }
  }
  if (quote !== '') throw new Error('No closing quotation')
  if (word !== null) words.push(word)
  return words
}
