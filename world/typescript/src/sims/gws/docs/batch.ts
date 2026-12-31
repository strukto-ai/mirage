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
import type { JsonValue, Reply } from '../../../engine/index.ts'
import { may } from '../drive/access.ts'
import { isEditorMime, touchNative } from '../drive/item.ts'
import type { GwsState } from '../store/state.ts'
import { asBool, asObj, asObjArr, asStr, asStrArr } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { googleError, invalidArgument, isReply, NO_ENTITY, ok } from '../wire/reply.ts'
import type { DocBody, DocTab, DriveItem } from '../store/types.ts'
import { allDocTabs, copyDocTabs, findDocTab, firstTabOf, revisionIdOf } from './body.ts'
import { isWhole } from '../sheets/mask.ts'
import type { MaskPath } from '../sheets/mask.ts'
import { maskOf } from '../sheets/request.ts'
import { TEXT_STYLE } from './fields.ts'
import { occurrencesOf } from './replace.ts'
import { edit, restyle, stylesOf } from './style.ts'

// Why a batch's writeControl refuses it, or null. A document keeps no revision
// but its latest, so an older target is taken for that one.
function writeControlRefusal(control: JsonObj, doc: DocBody): string | null {
  const { requiredRevisionId: required, targetRevisionId: target } = control
  if (required !== undefined && required !== revisionIdOf(doc))
    return `The required revision ID '${String(required)}' does not match the latest revision.`
  if (target === undefined) return null
  const revision = /^rev-(\d+)$/.exec(String(target))?.[1]
  return revision !== undefined && Number(revision) <= doc.revision
    ? null
    : `Invalid revision ID: ${String(target)}`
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
function insertRefusal(at: JsonObj, text: string, index: number): string | null {
  if (index < 0) return NEGATIVE
  const segment = segmentRefusal(at)
  if (segment !== null) return segment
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

// Why a range is no part of a tab's text, or null.
function rangeRefusal(range: JsonObj, text: string, start: number, stop: number): string | null {
  if (stop < start) return 'Invalid range: end index cannot be less than start index'
  if (start < 0) return NEGATIVE
  const segment = segmentRefusal(range)
  if (segment !== null) return segment
  const end = endIndexOf(text)
  if (start >= end) return pastEnd(start, end)
  if (stop > end) return pastEnd(stop - 1, end)
  if (stop === start) return 'The range should not be empty.'
  return start === 0 ? 'Cannot operate on the first section break in the document.' : null
}

// Why a range that is there cannot be deleted, or null.
function deleteRefusal(text: string, start: number, stop: number): string | null {
  if (stop === endIndexOf(text))
    return 'The range cannot include the newline character at the end of the segment.'
  return splitsPair(text, start) || splitsPair(text, stop)
    ? 'Invalid deletion range. Cannot delete the requested range.'
    : null
}

// Why a style's link leads nowhere in the document, which has no headings and
// no bookmarks to lead to, or null.
function linkRefusal(doc: DocBody, style: JsonObj, paths: readonly MaskPath[]): string | null {
  if (!isWhole(paths) && !paths.some(([head]) => head === 'link')) return null
  const link = asObj(style.link)
  const invalid = (what: string): string => `Cannot link to an invalid ${what} ID.`
  if ('heading' in link || 'headingId' in link) return invalid('heading')
  if ('bookmark' in link || 'bookmarkId' in link) return invalid('bookmark')
  return 'tabId' in link && findDocTab(doc, asStr(link.tabId) ?? '') === undefined
    ? invalid('tab')
    : null
}

// eslint-disable-next-line no-control-regex
const DROPPED = /[\u0000-\u0008\u000c-\u001f\ue000-\uf8ff]/g

// Text as Docs keeps it: without control characters but tab, newline and
// vertical tab, without private-use ones, and with half an emoji replaced.
function kept(text: string): string {
  return Buffer.from(text).toString().replace(DROPPED, '')
}

/** What Docs answers for the id of a file that is no document. */
export function noDocument(file: DriveItem): Reply {
  return isEditorMime(file.mimeType)
    ? NO_ENTITY
    : invalidArgument('Request contains an invalid argument.')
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
export function docsBatchUpdate(st: GwsState, id: string, body: JsonObj): Reply {
  const live = st.docs.get(id)
  const item = st.files.get(id)
  if (item === undefined) return NO_ENTITY
  if (!may(st, item, 'commenter'))
    return googleError(403, 'The caller does not have permission', 'PERMISSION_DENIED')
  if (live === undefined) return noDocument(item)
  const requests = asObjArr(body.requests)
  if (requests.length === 0) return invalidArgument('Must specify at least one request.')
  // Every request says what it is, and text where it goes, before any is applied.
  for (const [i, request] of requests.entries()) {
    const [kind] = Object.keys(request)
    if (kind === undefined)
      return invalidArgument(`Invalid requests[${String(i)}]: No request set.`)
    const { location, endOfSegmentLocation } = asObj(request.insertText)
    if (kind === 'insertText' && location === undefined && endOfSegmentLocation === undefined)
      return invalidArgument(
        `Invalid requests[${String(i)}].insertText: No insertion location set.`,
      )
  }
  if (!may(st, item, 'writer')) {
    const [kind = ''] = Object.keys(requests[0] ?? {})
    return googleError(
      403,
      `Forbidden requests[0].${kind}: Write access is required, comment-only access is not sufficient.`,
      'PERMISSION_DENIED',
    )
  }
  const control = asObj(body.writeControl)
  if (control.writeMode === 'SUGGEST') return invalidArgument('Unsupported writeMode: SUGGEST')
  const refusal = writeControlRefusal(control, live)
  if (refusal !== null) return invalidArgument(refusal)
  const doc: DocBody = {
    title: live.title,
    tabs: copyDocTabs(live.tabs),
    revision: live.revision,
  }
  const replies: JsonValue[] = []
  // Where the request before this one deleted text, and what its first letter looked like.
  let deleted: { tab: DocTab; at: number; style: JsonObj } | null = null
  for (const [i, request] of requests.entries()) {
    const gap = deleted
    deleted = null
    const [kind = ''] = Object.keys(request)
    const refuse = (why: string): Reply =>
      invalidArgument(`Invalid requests[${String(i)}].${kind}: ${why}`)
    if ('insertText' in request) {
      const r = asObj(request.insertText)
      // Whichever of the two location shapes the request used carries the
      // tabId, so both are consulted rather than only the indexed one.
      const at = asObj(r.location ?? r.endOfSegmentLocation)
      const tab = tabFor(doc, at)
      if (tab === null) return refuse(UNKNOWN_TAB)
      const text = asStr(r.text) ?? ''
      if (text === '') return refuse('Insert text requests must specify text to insert.')
      const index = r.location === undefined ? endIndexOf(tab.text) - 1 : Number(at.index ?? 0)
      const refused = insertRefusal(at, tab.text, index)
      if (refused !== null) return refuse(refused)
      const looks = gap?.tab === tab && gap.at === index ? gap.style : undefined
      edit(tab, [[index - 1, index - 1]], kept(text), looks)
      replies.push({})
    } else if ('deleteContentRange' in request) {
      const { range: sentRange } = asObj(request.deleteContentRange)
      if (sentRange === undefined)
        return refuse('Delete content range requests must include a range to delete.')
      const range = asObj(sentRange)
      const tab = tabFor(doc, range)
      if (tab === null) return refuse(UNKNOWN_TAB)
      if (range.startIndex === undefined || range.endIndex === undefined)
        return refuse('Invalid range: must contain a start and end index')
      const [start, stop] = [Number(range.startIndex), Number(range.endIndex)]
      const refused =
        rangeRefusal(range, tab.text, start, stop) ?? deleteRefusal(tab.text, start, stop)
      if (refused !== null) return refuse(refused)
      const style = stylesOf(tab)[start - 1] ?? {}
      if (style.link === undefined) deleted = { tab, at: start, style }
      edit(tab, [[start - 1, stop - 1]], '')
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
      // reply counts the occurrences across all of them. Tabs named by an
      // empty list are none.
      const tabs =
        r.tabsCriteria === undefined
          ? allDocTabs(doc)
          : (asStrArr(asObj(r.tabsCriteria).tabIds) ?? []).map((tabId) => tabFor(doc, { tabId }))
      let occurrences = 0
      for (const tab of tabs) {
        if (tab === null) return refuse(UNKNOWN_TAB)
        const found = occurrencesOf(tab.text, needle, asBool(contains.matchCase) ?? false)
        edit(tab, found, kept(asStr(r.replaceText) ?? ''))
        occurrences += found.length
      }
      replies.push({
        replaceAllText: occurrences === 0 ? {} : { occurrencesChanged: occurrences },
      })
    } else if ('updateTextStyle' in request) {
      const r = asObj(request.updateTextStyle)
      if (r.range === undefined)
        return refuse('Update text style requests must specify an update range.')
      const range = asObj(r.range)
      const tab = tabFor(doc, range)
      if (tab === null) return refuse(UNKNOWN_TAB)
      const paths = maskOf(r.fields, TEXT_STYLE, { index: i, kind })
      if (isReply(paths)) return paths
      if (range.startIndex === undefined || range.endIndex === undefined)
        return refuse('Invalid range: must contain a start and end index')
      const [start, stop] = [Number(range.startIndex), Number(range.endIndex)]
      const style = asObj(r.textStyle)
      const refused =
        rangeRefusal(range, tab.text, start, stop) ??
        linkRefusal(doc, style, paths) ??
        restyle(tab, [start - 1, stop - 1], style, paths)
      if (refused !== null) return refuse(refused)
      replies.push({})
    } else {
      return invalidArgument(`Unsupported request: ${kind}`)
    }
  }
  // Every request succeeded, so the copy becomes the document, a revision on.
  // A batch that changed nothing leaves the file's time as it was.
  if (isDeepStrictEqual(live.tabs, doc.tabs)) {
    item.version += 1
    st.markFileChanged(id)
  } else touchNative(st, id)
  live.tabs = doc.tabs
  live.revision += 1
  return ok({
    replies,
    writeControl: { requiredRevisionId: revisionIdOf(live) },
    documentId: id,
    suggestionResponses: requests.map(() => ({})),
    commentUpdateState: 'NO_UPDATES_REQUESTED',
  })
}
