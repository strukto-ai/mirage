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

// What a new document's NORMAL_TEXT looks like, by the API guide's sample
// document. Text set to one of these inherits it, so its style leaves it out.
const INHERITED: JsonObj = {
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
  link: {},
}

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

/**
 * Put `text` in place of each span of a tab's text. New text looks like what it
 * replaces, or like what it follows: the API says no more than that inserted
 * text generally matches the text before it. A new line in a link is no part of it.
 */
export function edit(
  tab: DocTab,
  spans: readonly (readonly [number, number])[],
  text: string,
): void {
  const before = tab.styles === undefined ? null : stylesOf(tab)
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
    const style = before?.[start === stop && start > 0 ? start - 1 : start] ?? PLAIN
    const { link, underline: _, ...unlinked } = style
    const newline = link === undefined ? style : unlinked
    if (before !== null)
      for (const unit of text.split('')) after.push(unit === '\n' ? newline : style)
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

// A style as Docs keeps it: a font has a weight, and what is inherited is left out.
function normal(style: JsonObj): JsonObj {
  const out = ordered(style, TEXT_STYLE)
  for (const key of ['backgroundColor', 'foregroundColor'])
    if (isObj(out[key])) out[key] = color(out[key])
  if (isObj(out.weightedFontFamily))
    out.weightedFontFamily = { weight: 400, ...out.weightedFontFamily }
  return Object.fromEntries(
    Object.entries(out).filter(([key, value]) => !isDeepStrictEqual(value, INHERITED[key])),
  )
}

function fontRefusal({ weightedFontFamily }: JsonObj): string | null {
  if (weightedFontFamily === undefined) return null
  const { fontFamily, weight } = asObj(weightedFontFamily)
  if ((asStr(fontFamily) ?? '') === '') return 'The font family must be set.'
  const steps = Number(weight) / 100
  return Number.isInteger(steps) && steps >= 1 && steps <= 9
    ? null
    : 'The font weight must be a multiple of 100 between 100 and 900.'
}

/**
 * Give a stretch of a tab's text what `sent` holds of the fields `paths` names,
 * or say why not. A link underlines its text and is never on a newline; text a
 * link is taken off looks like the text before it. Docs also colors a link.
 */
export function restyle(
  tab: DocTab,
  [start, stop]: readonly [number, number],
  sent: JsonObj,
  paths: readonly MaskPath[],
): string | null {
  const styles = stylesOf(tab)
  const names = isWhole(paths) || paths.some(([head]) => head === 'link')
  const links = names && Object.keys(asObj(sent.link)).length > 0
  const { link: ahead, ...before } = styles[start - 1] ?? PLAIN
  const unlinked = ahead === undefined ? before : PLAIN
  const { link: _, ...bare } = sent
  // A link the range takes a part of points to the new place all along.
  const relink = (from: number, step: number): void => {
    const held = styles[from]?.link
    if (!links || held === undefined) return
    for (let i = from + step; isDeepStrictEqual(styles[i]?.link, held); i += step)
      styles[i] = { ...styles[i], link: asObj(sent.link) }
  }
  relink(start, -1)
  relink(stop - 1, 1)
  // The new style of each old one, on text and on a newline.
  const made = [new Map<JsonObj, JsonObj>(), new Map<JsonObj, JsonObj>()] as const
  for (let i = start; i < stop; i += 1) {
    const newline = i === tab.text.length || tab.text[i] === '\n'
    const known = made[newline ? 1 : 0]
    const old = styles[i] ?? PLAIN
    let style = known.get(old)
    if (style === undefined) {
      const linked = links && !newline
      const base = linked
        ? { ...old, underline: true }
        : names && old.link !== undefined
          ? unlinked
          : old
      style = normal(applyMask(base, linked ? sent : bare, paths, TEXT_STYLE))
      const refused = fontRefusal(style)
      if (refused !== null) return refused
      known.set(old, style)
    }
    styles[i] = style
  }
  keep(tab, styles)
  return null
}
