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

// Every entry read off a link real Linear minted for a test issue
// (2026-12-05): what a character becomes in an issue link's title slug. A
// letter left out keeps its accent-free form, a letter of another script
// stays as it is (日本), and anything else is dropped.
const SPELLED: Record<string, string> = {
  $: 'dollar',
  '%': 'percent',
  '&': 'and',
  '€': 'euro',
  '£': 'pound',
  '¥': 'yen',
  '¢': 'cent',
  '©': 'c',
  '®': 'r',
  '™': 'tm',
  '♥': 'love',
  '∞': 'infinity',
  '∑': 'sum',
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
  ø: 'o',
  ł: 'l',
  đ: 'dj',
  ð: 'd',
  þ: 'th',
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  д: 'd',
  е: 'e',
  ё: 'yo',
  ж: 'zh',
  з: 'z',
  и: 'i',
  й: 'j',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'h',
  ц: 'c',
  ч: 'ch',
  ш: 'sh',
  щ: 'sh',
  ъ: 'u',
  ы: 'y',
  ь: '',
  э: 'e',
  ю: 'yu',
  я: 'ya',
  і: 'i',
  ї: 'yi',
  є: 'ye',
  ґ: 'g',
  α: 'a',
  β: 'b',
  γ: 'g',
  δ: 'd',
  ε: 'e',
  ζ: 'z',
  η: 'h',
  θ: '8',
  ι: 'i',
  κ: 'k',
  λ: 'l',
  μ: 'm',
  ν: 'n',
  ξ: '3',
  ο: 'o',
  π: 'p',
  ρ: 'r',
  σ: 's',
  ς: 's',
  τ: 't',
  υ: 'y',
  φ: 'f',
  χ: 'x',
  ψ: 'ps',
  ω: 'w',
  ά: 'a',
  έ: 'e',
  ή: 'h',
  ί: 'i',
  ό: 'o',
  ύ: 'y',
  ώ: 'w',
}

// The longest slug real Linear links: past it the slug ends at its last
// whole word, or at this length when a single word runs past it.
const SLUG_MAX = 70

function spell(text: string): string {
  return Array.from(text, (ch) => SPELLED[ch] ?? ch).join('')
}

// Linear's title slug: lower case, each character above spelled, accents
// dropped, punctuation dropped (not turned into a dash, so "[py][ts] clean
// ssh" is pyts-clean-ssh), each run of spaces, dashes and underscores one
// dash.
export function slugOf(title: string): string {
  const plain = spell(spell(title.toLowerCase()).normalize('NFD').replace(/\p{M}/gu, ''))
  const slug = plain
    .replace(/[^\p{L}\p{Nd}\s_-]/gu, '')
    .trim()
    .replace(/[\s_-]+/g, '-')
    .replace(/^-|-$/g, '')
  const chars = Array.from(slug)
  if (chars.length <= SLUG_MAX) return slug
  const cut = chars.slice(0, SLUG_MAX).join('')
  if (chars[SLUG_MAX] === '-' || !cut.includes('-')) return cut
  return cut.slice(0, cut.lastIndexOf('-'))
}
