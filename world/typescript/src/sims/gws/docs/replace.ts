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

// How replaceAllText finds its text, as live Docs did on 2026-12-28: in a copy
// of the document with Latin accents and combining marks taken off, whatever
// matchCase says. No other script is folded, and nor are spaces or dashes.

// The Latin letters whose stroke or join Unicode does not call an accent.
// shortcut: those of living European languages; Docs folds some 60 rarer ones as well.
const LETTERS = new Map(
  'ÆAE æae ŒOE œoe ßss ØO øo ŁL łl ĐD đd ĦH ħh ŦT ŧt ĲIJ ĳij ıi ŉn'
    .split(' ')
    .map((pair) => [pair.charAt(0), pair.slice(1)]),
)
const LATIN = /[\u00c0-\u024f\u1e00-\u1eff]/
const MARK = /[\u0300-\u036f\u0591-\u05bd\u064b-\u065f\u0670\u20d0-\u20f0]/

// Text folded, and for each unit of it where in the text it came from. Three
// dots are looked for in an ellipsis too, but one or two are not.
function fold(text: string, dots: boolean): { folded: string; from: number[] } {
  let folded = ''
  const from: number[] = []
  for (const [i, unit] of text.split('').entries()) {
    if (i > 0 && MARK.test(unit)) continue
    const letter = LATIN.test(unit)
      ? (LETTERS.get(unit) ?? unit.normalize('NFD').charAt(0))
      : unit === '…' && dots
        ? '...'
        : unit
    folded += letter
    for (let k = 0; k < letter.length; k += 1) from.push(i)
  }
  from.push(text.length)
  return { folded, from }
}

/**
 * A tab's text with every occurrence of `needle` replaced, and how many there
 * were. The newline that ends a tab is found as any other, but stays.
 */
export function replaceAllText(
  stored: string,
  needle: string,
  replacement: string,
  matchCase: boolean,
): [string, number] {
  const text = `${stored}\n`
  const spelled = needle.replaceAll('…', '...')
  const { folded, from } = fold(text, spelled.includes('...'))
  // A straight quote finds a curly one, never the other way round.
  const source = fold(spelled, false)
    .folded.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
    .replaceAll('"', '["“”„‟]')
    .replaceAll("'", "['‘’‚‛]")
  let out = ''
  let cursor = 0
  let count = 0
  for (const match of folded.matchAll(new RegExp(source, matchCase ? 'gu' : 'giu'))) {
    const start = from[match.index] ?? 0
    // A letter found in part, the `s` of a `ß`, is replaced whole and once.
    if (start < cursor) continue
    out += text.slice(cursor, start) + replacement
    cursor = Math.max(from[match.index + match[0].length] ?? 0, start + 1)
    count += 1
  }
  return [cursor === text.length ? out : out + text.slice(cursor, -1), count]
}
