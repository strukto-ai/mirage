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

const UNKNOWN_TAB = 'Cannot apply request to an invalid tab ID.'
const NEGATIVE = 'Index must be greater than or equal to 0.'
const CLUSTERS = new Intl.Segmenter()

// The refusals below are Google's, word for word and in its order, as live
// Docs gave them on 2026-12-28. A tab's text starts at index 1.

// Why a place or a range names no segment kept here, or null: a tab's body is
// the only one.
function segmentRefusal(at: JsonObj): string | null {
  const id = asStr(at.segmentId) ?? ''
  return id === ''
    ? null
    : `Segment with ID ${id} was not found. If a segment ID is provided, it must be a header, ` +
        'footer or footnote ID. Use an empty segment ID to reference the body.'
}

// Whether an index falls between the two units of one character.
function splitsPair(text: string, index: number): boolean {
  return (text.codePointAt(index - 2) ?? 0) > 0xffff
}

// Whether an index falls inside what a reader sees as one character: a flag, a
// joined emoji, a letter and its accent.
function splitsCluster(text: string, index: number): boolean {
  const cluster = CLUSTERS.segment(text).containing(index - 1)
  return cluster !== undefined && cluster.index !== index - 1
}

// A tab's body ends after the last newline, which its stored text leaves out.
function endIndexOf(text: string): number {
  return text.length + 2
}

function pastEnd(index: number, end: number): string {
  return `Index ${String(index)} must be less than the end index of the referenced segment, ${String(end)}.`
}

// Why text cannot go in at an index, or null.
function insertRefusal(text: string, index: number): string | null {
  if (index < 0) return NEGATIVE
  if (index === 0)
    return (
      'The insertion index must be inside the bounds of an existing paragraph. ' +
      'You can still create new paragraphs by inserting newlines.'
    )
  const end = endIndexOf(text)
  if (index >= end) return pastEnd(index, end)
  return splitsCluster(text, index)
    ? 'The insertion index cannot be within a grapheme cluster.'
    : null
}

// Why a range cannot be deleted, or null.
function deleteRefusal(text: string, start: number, stop: number): string | null {
  if (stop < start) return 'Invalid range: end index cannot be less than start index'
  if (start < 0) return NEGATIVE
  const end = endIndexOf(text)
  if (start >= end) return pastEnd(start, end)
  if (stop > end) return pastEnd(stop - 1, end)
  if (stop === start) return 'The range should not be empty.'
  if (start === 0) return 'Cannot operate on the first section break in the document.'
  if (stop === end)
    return 'The range cannot include the newline character at the end of the segment.'
  return splitsPair(text, start) || splitsPair(text, stop)
    ? 'Invalid deletion range. Cannot delete the requested range.'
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
  if (requests.length === 0) return invalidArgument('Must specify at least one request.')
  for (const [i, sent] of requests.entries()) {
    const request = asObj(sent)
    const [kind] = Object.keys(request)
    if (kind === undefined)
      return invalidArgument(`Invalid requests[${String(i)}]: No request set.`)
    const refuse = (why: string): Reply =>
      invalidArgument(`Invalid requests[${String(i)}].${kind}: ${why}`)
    if ('insertText' in request) {
      const r = asObj(request.insertText)
      // Whichever of the two location shapes the request used carries the
      // tabId, so both are consulted rather than only the indexed one.
      const place = r.location ?? r.endOfSegmentLocation
      if (place === undefined) return refuse('No insertion location set.')
      const text = asStr(r.text) ?? ''
      if (text === '') return refuse('Insert text requests must specify text to insert.')
      const at = asObj(place)
      const tab = tabFor(doc, at)
      if (tab === null) return refuse(UNKNOWN_TAB)
      const index = r.location === undefined ? endIndexOf(tab.text) - 1 : Number(at.index ?? 0)
      const refused = segmentRefusal(at) ?? insertRefusal(tab.text, index)
      if (refused !== null) return refuse(refused)
      tab.text = tab.text.slice(0, index - 1) + text + tab.text.slice(index - 1)
      replies.push({})
    } else if ('deleteContentRange' in request) {
      const { range: sentRange } = asObj(request.deleteContentRange)
      if (sentRange === undefined)
        return refuse('Delete content range requests must include a range to delete.')
      const range = asObj(sentRange)
      if (range.startIndex === undefined || range.endIndex === undefined)
        return refuse('Invalid range: must contain a start and end index')
      const tab = tabFor(doc, range)
      if (tab === null) return refuse(UNKNOWN_TAB)
      const [start, stop] = [Number(range.startIndex), Number(range.endIndex)]
      const refused = segmentRefusal(range) ?? deleteRefusal(tab.text, start, stop)
      if (refused !== null) return refuse(refused)
      tab.text = tab.text.slice(0, start - 1) + tab.text.slice(stop - 1)
      replies.push({})
    } else if ('replaceAllText' in request) {
      const r = asObj(request.replaceAllText)
      const contains = asObj(r.containsText)
      const needle = asStr(contains.text) ?? ''
      if (needle === '') return refuse('The substring match text should not be empty')
      if (contains.searchByRegex === true)
        return invalidArgument('Unsupported request: replaceAllText with searchByRegex')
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
          if (tab === undefined) return refuse(UNKNOWN_TAB)
          targets.push(tab)
        }
      }
      let occurrences = 0
      for (const tab of targets) {
        const [text, changed] = replaceAllText(
          tab.text,
          needle,
          asStr(r.replaceText) ?? '',
          asBool(contains.matchCase) ?? false,
        )
        tab.text = text
        occurrences += changed
      }
      replies.push({ replaceAllText: { occurrencesChanged: occurrences } })
    } else {
      return invalidArgument(`Unsupported request: ${kind}`)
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
