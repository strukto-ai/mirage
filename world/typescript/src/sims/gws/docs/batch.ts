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

import type { JsonValue, Reply } from '../../../engine/index.ts'
import { touchNative } from '../drive/item.ts'
import type { GwsState } from '../store/state.ts'
import { asBool, asObj, asStr, asStrArr, isObj } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { invalidArgument, NOT_FOUND, ok } from '../wire/reply.ts'
import type { DocBody, DocTab } from '../store/types.ts'
import {
  allDocTabs,
  copyDocTabs,
  findDocTab,
  firstTabOf,
  replaceAllText,
  revisionIdOf,
} from './body.ts'

const WRITE_CONTROL_KEYS = ['requiredRevisionId', 'targetRevisionId']
const BAD_WRITE_CONTROL =
  'Invalid writeControl: must be an object with requiredRevisionId or targetRevisionId ' +
  'as a non-empty string'
const STALE_REVISION =
  'The required revision ID is not the latest revision of the document; ' +
  'the request was not processed.'

// Why a batch's writeControl refuses it, or null: none, or an empty one, is
// no control; requiredRevisionId must name the document's revision now, and
// targetRevisionId applies the batch to the latest.
function writeControlRefusal(control: JsonValue | undefined, current: string): string | null {
  if (control === undefined || control === null) return null
  if (!isObj(control)) return BAD_WRITE_CONTROL
  const keys = Object.keys(control)
  const unknown = keys.find((key) => !WRITE_CONTROL_KEYS.includes(key))
  if (unknown !== undefined)
    return `Invalid JSON payload received. Unknown name "${unknown}" at 'write_control': Cannot find field.`
  if (keys.length === WRITE_CONTROL_KEYS.length)
    return 'Invalid writeControl: requiredRevisionId and targetRevisionId are mutually exclusive'
  if (keys.some((key) => typeof control[key] !== 'string' || control[key] === ''))
    return BAD_WRITE_CONTROL
  const required = control.requiredRevisionId
  return required !== undefined && required !== current ? STALE_REVISION : null
}

// The tab a location-bearing request applies to. A request that names no
// tab lands on the FIRST one, which is the API's documented default for
// every request but the three that instead default to all tabs.
//
// An unknown tabId is refused rather than silently redirected to the
// first: a caller that mistyped one would otherwise see a successful
// write land somewhere it never named.
function tabFor(doc: DocBody, location: JsonObj): DocTab | null {
  const tabId = asStr(location.tabId)
  if (tabId === undefined || tabId === '') return firstTabOf(doc)
  return findDocTab(doc, tabId) ?? null
}

const UNKNOWN_TAB = 'Invalid requests: tabId not found in the document'
const SPLITS_PAIR = 'splits a surrogate pair; indices count UTF-16 code units.'

// An index left out is 0, and one may come as text, as in any Google request.
function indexOf(value: JsonValue | undefined): number {
  const index = Number(value ?? 0)
  return Number.isInteger(index) ? index : 0
}

// Whether an index falls between the two units of one character. A tab's text
// starts at index 1.
function splitsPair(text: string, index: number): boolean {
  return (text.codePointAt(index - 2) ?? 0) > 0xffff
}

// A tab's body ends after the last newline, which its stored text leaves out.
function endIndexOf(text: string): number {
  return text.length + 2
}

function pastEnd(index: number, end: number): string {
  return `Index ${String(index)} must be less than the end index of the referenced segment, ${String(end)}.`
}

// Why text cannot go in at an index, or null. The words are Google's, from
// errors callers have posted, except SPLITS_PAIR: its docs refuse half a pair
// for a delete only, and no measured insert says what happens there.
function insertRefusal(text: string, index: number): string | null {
  if (index < 1)
    return (
      'The insertion index must be inside the bounds of an existing paragraph. ' +
      'You can still create new paragraphs by inserting newlines.'
    )
  const end = endIndexOf(text)
  if (index >= end) return pastEnd(index, end)
  return splitsPair(text, index) ? `Index ${String(index)} ${SPLITS_PAIR}` : null
}

// Why a range cannot be deleted, or null.
function deleteRefusal(text: string, start: number, stop: number): string | null {
  if (stop <= start) return 'The range should not be empty.'
  if (start < 1) return 'Cannot delete the requested range.'
  const end = endIndexOf(text)
  if (stop > end) return pastEnd(stop, end)
  if (stop === end)
    return 'The range cannot include the newline character at the end of the segment.'
  return splitsPair(text, start) || splitsPair(text, stop)
    ? `The range ${String(start)}-${String(stop)} ${SPLITS_PAIR}`
    : null
}

/**
 * Apply a batch, all of it or none of it.
 *
 * "Each request is validated before being applied. If any request is not
 * valid, then the entire request will fail and nothing will be applied."
 * So the batch runs against a COPY of the tabs and commits only once every
 * request has succeeded. Mutating in place and returning early on the
 * second request left the first one applied, and the write route persists
 * unconditionally, so a caller retrying the failed batch would have
 * duplicated it.
 */
export function docsBatchUpdate(
  st: GwsState,
  id: string,
  requests: JsonValue[],
  writeControl?: JsonValue,
): Reply {
  const live = st.docs.get(id)
  if (live === undefined) return NOT_FOUND
  const refusal = writeControlRefusal(writeControl, revisionIdOf(live))
  if (refusal !== null) return invalidArgument(refusal)
  const doc: DocBody = {
    title: live.title,
    tabs: copyDocTabs(live.tabs),
    revision: live.revision,
  }
  const replies: JsonValue[] = []
  for (const [i, sent] of requests.entries()) {
    // A null field is an absent one.
    const set = Object.entries(asObj(sent)).filter(([, value]) => value !== null)
    if (set.length !== 1) {
      const why = set.length === 0 ? 'No request set.' : 'A request takes exactly one kind.'
      return invalidArgument(`Invalid requests[${String(i)}]: ${why}`)
    }
    const request = Object.fromEntries(set)
    if ('insertText' in request) {
      const r = asObj(request.insertText)
      const text = asStr(r.text) ?? ''
      const location = asObj(r.location)
      const endOfSegment = asObj(r.endOfSegmentLocation)
      const placed = isObj(r.location)
      if (placed === isObj(r.endOfSegmentLocation))
        return invalidArgument(
          `Invalid requests[${String(i)}].insertText: takes exactly one of location and endOfSegmentLocation`,
        )
      // Whichever of the two location shapes the request used carries the
      // tabId, so both are consulted rather than only the indexed one.
      const tab = tabFor(doc, placed ? location : endOfSegment)
      if (tab === null) return invalidArgument(UNKNOWN_TAB)
      const index = placed ? indexOf(location.index) : endIndexOf(tab.text) - 1
      const refused = insertRefusal(tab.text, index)
      if (refused !== null)
        return invalidArgument(`Invalid requests[${String(i)}].insertText: ${refused}`)
      tab.text = tab.text.slice(0, index - 1) + text + tab.text.slice(index - 1)
      replies.push({})
    } else if ('deleteContentRange' in request) {
      const range = asObj(asObj(request.deleteContentRange).range)
      const tab = tabFor(doc, range)
      if (tab === null) return invalidArgument(UNKNOWN_TAB)
      const [start, stop] = [indexOf(range.startIndex), indexOf(range.endIndex)]
      const refused = deleteRefusal(tab.text, start, stop)
      if (refused !== null)
        return invalidArgument(`Invalid requests[${String(i)}].deleteContentRange: ${refused}`)
      tab.text = tab.text.slice(0, start - 1) + tab.text.slice(stop - 1)
      replies.push({})
    } else if ('replaceAllText' in request) {
      const r = asObj(request.replaceAllText)
      const contains = asObj(r.containsText)
      // One of the three requests that default to ALL tabs rather than to
      // the first, so an absent tabsCriteria means every tab and the
      // reply counts the occurrences across all of them.
      const named = asStrArr(asObj(r.tabsCriteria).tabIds)
      let targets: DocTab[]
      if (named === undefined || named.length === 0) {
        targets = allDocTabs(doc)
      } else {
        targets = []
        for (const tabId of named) {
          const tab = findDocTab(doc, tabId)
          if (tab === undefined) return invalidArgument(UNKNOWN_TAB)
          targets.push(tab)
        }
      }
      let occurrences = 0
      for (const tab of targets) {
        const [text, changed] = replaceAllText(
          tab.text,
          asStr(contains.text) ?? '',
          asStr(r.replaceText) ?? '',
          asBool(contains.matchCase) ?? false,
        )
        tab.text = text
        occurrences += changed
      }
      replies.push({ replaceAllText: { occurrencesChanged: occurrences } })
    } else {
      return invalidArgument(`Unsupported request: ${Object.keys(request).join(',')}`)
    }
  }
  // Every request succeeded, so the copy becomes the document, a revision on.
  live.tabs = doc.tabs
  live.revision += 1
  touchNative(st, id)
  return ok({
    documentId: id,
    replies,
    writeControl: { requiredRevisionId: revisionIdOf(live) },
  })
}
