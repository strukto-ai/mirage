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

import { isDeepStrictEqual } from 'node:util'

import type { DocTab, StyleRun } from '../store/types.ts'
import { applyMask, isWhole } from '../sheets/mask.ts'
import type { MaskPath } from '../sheets/mask.ts'
import { ordered } from '../sheets/fields.ts'
import { asObj, asStr, isObj } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { TEXT_STYLE } from './fields.ts'

const PLAIN: JsonObj = {}

/** What a new document's NORMAL_TEXT looks like, which text of an upload spells out (live, 2026-12-31). */
export const UPLOADED: JsonObj = {
  bold: false,
  italic: false,
  underline: false,
  strikethrough: false,
  smallCaps: false,
  backgroundColor: {},
  foregroundColor: { color: { rgbColor: {} } },
  fontSize: { magnitude: 11, unit: 'PT' },
  weightedFontFamily: { fontFamily: 'Arial', weight: 400 },
  baselineOffset: 'NONE',
}

// Text set to one of these inherits it, so its style leaves it out.
const INHERITED: JsonObj = { ...UPLOADED, link: {} }

/** The style of each unit of a tab's text, and of the newline that ends it. Units of one run share theirs. */
// shortcut: each edit of styled text walks the whole tab, some 0.1 s for a million letters; splice the runs if that matters.
export function stylesOf(tab: DocTab): JsonObj[] {
  const styles = (tab.styles ?? []).flatMap(({ length, style }) =>
    Array.from({ length }, () => style),
  )
  return Array.from({ length: tab.text.length + 1 }, (_, i) => styles[i] ?? PLAIN)
}

function keep(tab: DocTab, styles: readonly JsonObj[]): void {
  const runs: StyleRun[] = []
  for (const style of styles) {
    const last = runs.at(-1)
    if (last !== undefined && (last.style === style || isDeepStrictEqual(last.style, style)))
      last.length += 1
    else runs.push({ length: 1, style })
  }
  if (runs.every(({ style }) => Object.keys(style).length === 0)) delete tab.styles
  else tab.styles = runs
}

// What text put in at `at` looks like: the text before it, or after it at the
// start of a paragraph. It joins a link only from inside, and not on a new line.
function inserted(tab: DocTab, styles: readonly JsonObj[], at: number, text: string): JsonObj {
  const opens = at === 0 || tab.text[at - 1] === '\n'
  const next = styles[at] ?? PLAIN
  const style = opens ? next : (styles[at - 1] ?? PLAIN)
  if (style.link === undefined) return style
  if (!opens && isDeepStrictEqual(next.link, style.link))
    return text.startsWith('\n') ? PLAIN : style
  return opens || next.link !== undefined ? PLAIN : next
}

/**
 * Put `text` in place of each span of a tab's text. It looks like the first
 * letter it replaces, as `looks` says, or as text put in there does.
 */
export function edit(
  tab: DocTab,
  spans: readonly (readonly [number, number])[],
  text: string,
  looks?: JsonObj,
): void {
  const before = tab.styles === undefined && looks === undefined ? null : stylesOf(tab)
  const after: JsonObj[] = []
  let out = ''
  let cursor = 0
  const upTo = (end: number): void => {
    out += tab.text.slice(cursor, end)
    for (let i = cursor; before !== null && i < end; i += 1) after.push(before[i] ?? PLAIN)
  }
  for (const [start, stop] of spans) {
    upTo(start)
    out += text
    if (before !== null) {
      const style =
        looks ?? (start === stop ? inserted(tab, before, start, text) : (before[start] ?? PLAIN))
      for (let i = 0; i < text.length; i += 1) after.push(style)
    }
    cursor = stop
  }
  upTo(tab.text.length)
  if (before !== null) after.push(before.at(-1) ?? PLAIN)
  tab.text = out
  if (before !== null) keep(tab, after)
}

// A color without its channels at zero, as an answer leaves them out.
function color(value: JsonObj): JsonObj {
  const { rgbColor } = asObj(value.color)
  if (!isObj(rgbColor)) return value
  return {
    color: { rgbColor: Object.fromEntries(Object.entries(rgbColor).filter(([, v]) => v !== 0)) },
  }
}

// A style as Docs keeps it: bold is a weight of its own, and what was set to the inherited is left out.
function normal(style: JsonObj, old: JsonObj): JsonObj {
  const out = ordered(style, TEXT_STYLE)
  for (const key of ['backgroundColor', 'foregroundColor'])
    if (isObj(out[key])) out[key] = color(out[key])
  if (out.bold === true && isObj(out.weightedFontFamily))
    out.weightedFontFamily = { ...out.weightedFontFamily, weight: 400 }
  return Object.fromEntries(
    Object.entries(out).filter(
      ([key, value]) =>
        !isDeepStrictEqual(value, INHERITED[key]) || isDeepStrictEqual(value, old[key]),
    ),
  )
}

const REGULAR = 400
const BOLD = 700

// What a request asks of a font: its weight says whether the text is bold,
// unless the request says that too. Or why there is no such font.
function fontAsked(
  sent: JsonObj,
  paths: readonly MaskPath[],
): [JsonObj, readonly MaskPath[]] | string {
  const names = (field: string): boolean => isWhole(paths) || paths.some(([head]) => head === field)
  if (sent.weightedFontFamily === undefined || !names('weightedFontFamily')) return [sent, paths]
  const { fontFamily, weight: asked } = asObj(sent.weightedFontFamily)
  if ((asStr(fontFamily) ?? '') === '')
    return 'Invalid `weighted_font_family.font_family`. Must provide a valid font family.'
  const weighed =
    isWhole(paths) ||
    paths.some(([head, part]) => head === 'weightedFontFamily' && (part ?? 'weight') === 'weight')
  const weight = (weighed && Number(asked ?? 0)) || REGULAR
  if (weight % 100 !== 0 || weight < 100 || weight > 900)
    return `Font weight ${String(weight)} is not supported.`
  const font = { fontFamily: fontFamily ?? '', weight: weight === BOLD ? REGULAR : weight }
  return [
    {
      ...sent,
      weightedFontFamily: font,
      bold: names('bold') ? (sent.bold ?? false) : weight === BOLD,
    },
    [...paths, ['weightedFontFamily'], ['bold']],
  ]
}

/** The part of a style's link a mask names, or null when it names none. */
export function linkAsked(style: JsonObj, paths: readonly MaskPath[]): JsonObj | null {
  const link = asObj(style.link)
  const kinds = paths.filter(([head]) => head === 'link').map(([, kind]) => kind)
  if (isWhole(paths) || kinds.includes(undefined)) return link
  if (kinds.length === 0) return null
  return Object.fromEntries(Object.entries(link).filter(([kind]) => kinds.includes(kind)))
}

const LINK_COLOR: JsonObj = {
  color: { rgbColor: { red: 0.06666667, green: 0.33333334, blue: 0.8 } },
}

// An address without a scheme is one of the web.
const addressed = (url: string): string =>
  /^(#|\s*[a-z][a-z\d+-]*:)/i.test(url) ? url : `http://${url}`

/**
 * Give a stretch of a tab's text what `asked` holds of the fields `mask`
 * names, or say why not. Up to the end of a paragraph's text is up to the end
 * of the paragraph. A link colors and underlines its text and is never on a
 * newline; text it is taken off loses all three. Live Docs, 2026-12-31.
 */
export function restyle(
  tab: DocTab,
  [start, end]: readonly [number, number],
  asked: JsonObj,
  mask: readonly MaskPath[],
): string | null {
  const font = fontAsked(asked, mask)
  if (typeof font === 'string') return font
  const [sent, paths] = font
  const { link: _, ...bare } = sent
  const to = linkAsked(sent, paths)
  const url = to?.url
  const link = typeof url === 'string' ? { url: addressed(url) } : (to ?? {})
  // An empty address is no link, and asks nothing of the one there is.
  const linked = url !== '' && Object.keys(link).length > 0
  const kinds = paths.filter(([head]) => head === 'link').map(([, kind]) => kind)
  const unlinks = (held: JsonObj): boolean =>
    isWhole(paths) ||
    (url !== '' && kinds.some((kind) => kind === undefined || Object.hasOwn(held, kind)))
  const styles = stylesOf(tab)
  // A link the range takes a part of points to the new place all along.
  const relink = (from: number, step: number): void => {
    const held = styles[from]?.link
    if (!linked || held === undefined) return
    for (let i = from + step; isDeepStrictEqual(styles[i]?.link, held); i += step)
      styles[i] = { ...styles[i], link }
  }
  relink(start, -1)
  relink(end - 1, 1)
  const newlineAt = (i: number): boolean => (tab.text[i] ?? '\n') === '\n'
  const stop = newlineAt(end) && !newlineAt(end - 1) ? end + 1 : end
  const others = paths.filter(([head]) => head !== 'link')
  // The new style of each old one, on text and on a newline.
  const made = [new Map<JsonObj, JsonObj>(), new Map<JsonObj, JsonObj>()] as const
  for (let i = start; i < stop; i += 1) {
    const newline = newlineAt(i)
    const known = made[newline ? 1 : 0]
    const old = styles[i] ?? PLAIN
    let style = known.get(old)
    if (style === undefined) {
      const { link: held, underline: __, foregroundColor: ___, ...rest } = old
      const base =
        linked && !newline
          ? { ...old, underline: true, foregroundColor: LINK_COLOR }
          : held !== undefined && unlinks(asObj(held))
            ? rest
            : old
      style = applyMask(base, bare, others, TEXT_STYLE)
      if (linked && !newline) style.link = link
      style = normal(style, old)
      known.set(old, style)
    }
    styles[i] = style
  }
  keep(tab, styles)
  return null
}
