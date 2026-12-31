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

import type { JsonValue } from '../../../engine/index.ts'
import { may } from '../drive/access.ts'
import type { GwsState } from '../store/state.ts'
import type { DocBody, DocTab, DriveItem } from '../store/types.ts'
import type { JsonObj } from '../wire/json.ts'
import { UPLOADED, stylesOf } from './style.ts'

// The flat text string is authoritative; the Document body JSON is rebuilt
// from it on read with real index arithmetic (offset 1 sits right after the
// sectionBreak slot, each paragraph carries its trailing newline).
function buildDocBody(tab: DocTab): { content: JsonValue[] } {
  const content: JsonValue[] = [
    {
      endIndex: 1,
      sectionBreak: {
        sectionStyle: {
          columnSeparatorStyle: 'NONE',
          contentDirection: 'LEFT_TO_RIGHT',
          sectionType: 'CONTINUOUS',
        },
      },
    },
  ]
  const styles = stylesOf(tab)
  const normalized = tab.text + '\n'
  let cursor = 1
  const paragraphs = normalized.split('\n')
  if (paragraphs[paragraphs.length - 1] === '') paragraphs.pop()
  for (const para of paragraphs) {
    const paraText = para + '\n'
    const startIndex = cursor
    const endIndex = cursor + paraText.length
    const elements: JsonValue[] = []
    for (let from = startIndex, at = from + 1; at <= endIndex; at += 1) {
      const textStyle = styles[from - 1] ?? {}
      if (at < endIndex && styles[at - 1] === textStyle) continue
      const run = paraText.slice(from - startIndex, at - startIndex)
      // Half an emoji, styled apart from its other half, reads as a question mark.
      const content = run.replace(/\p{Surrogate}/gu, '?')
      elements.push({ startIndex: from, endIndex: at, textRun: { content, textStyle } })
      from = at
    }
    content.push({
      startIndex,
      endIndex,
      paragraph: {
        elements,
        paragraphStyle: { namedStyleType: 'NORMAL_TEXT', direction: 'LEFT_TO_RIGHT' },
      },
    })
    cursor = endIndex
  }
  return { content }
}

// A fresh document's only tab. Google names it "Tab 1" and mints an opaque
// id; the sim's is positional so truth files stay stable across runs.
export function initialDocTab(text = ''): DocTab {
  return { tabId: 't.0', title: 'Tab 1', text, childTabs: [] }
}

/** A document's only tab, of text from an upload. */
export function uploadedDocTab(text: string): DocTab {
  const tab = initialDocTab(text)
  return text === '' ? tab : { ...tab, styles: [{ length: text.length + 1, style: UPLOADED }] }
}

// Pre-order, which is the order the API reports tabs in and therefore the
// order `replaceAllText` visits them in when no tabsCriteria narrows it.
export function allDocTabs(doc: DocBody): DocTab[] {
  const out: DocTab[] = []
  const walk = (tabs: DocTab[]): void => {
    for (const tab of tabs) {
      out.push(tab)
      walk(tab.childTabs)
    }
  }
  walk(doc.tabs)
  return out
}

// The tab a request with no tabId lands on, which the API documents as the
// first tab. A document always has one, so a caller never has to branch.
export function firstTabOf(doc: DocBody): DocTab {
  const first = doc.tabs[0]
  if (first === undefined) throw new Error('a document always has one tab')
  return first
}

export function findDocTab(doc: DocBody, tabId: string): DocTab | undefined {
  return allDocTabs(doc).find((t) => t.tabId === tabId)
}

// Every tab's text, in reporting order. This is what an export or a
// fullText search sees, because both are about the document rather than
// about one of its tabs.
export function docPlainText(doc: DocBody): string {
  return allDocTabs(doc)
    .map((t) => t.text.replaceAll('\r\n', '\n'))
    .join('\n')
}

export function copyDocTabs(tabs: DocTab[]): DocTab[] {
  return tabs.map((t) => ({ ...t, childTabs: copyDocTabs(t.childTabs) }))
}

function fmtTab(tab: DocTab, index: number, parentTabId: string | null, nesting: number): JsonObj {
  const tabProperties: JsonObj = { tabId: tab.tabId, title: tab.title, index }
  // Both are ABSENT on a root tab, probed against the live API on
  // 2026-09-10: a real root tab answers with exactly
  // {index, tabId, title}. `nestingLevel` is documented output-only and
  // Google does not send it at depth 0 even though it sends `index: 0`,
  // so emitting a 0 here would invent a field a caller could come to
  // depend on and then find missing in production, which is the same
  // trap includeTabsContent itself set.
  if (parentTabId !== null) {
    tabProperties.parentTabId = parentTabId
    tabProperties.nestingLevel = nesting
  }
  const out: JsonObj = { tabProperties, documentTab: { body: buildDocBody(tab) } }
  if (tab.childTabs.length > 0) {
    out.childTabs = tab.childTabs.map((child, i) => fmtTab(child, i, tab.tabId, nesting + 1))
  }
  return out
}

// A document's revisionId: it moves on with each batch and each upload.
export function revisionIdOf(doc: DocBody): string {
  return `rev-${String(doc.revision)}`
}

/**
 * The documents.get response, in one of its two exclusive shapes.
 *
 * `includeTabsContent` is not a verbosity knob, it is a shape switch: with
 * it the content lives under `tabs[]` and the singleton fields are left
 * empty, and without it the singleton fields carry the FIRST tab while
 * `tabs` stays empty. Filling both would be the one thing a sim must not
 * do here, because it would let a caller that still reads `.body` pass
 * against a multi-tab document that the real API answers with an empty
 * `.body`.
 */
export function fmtDocument(
  st: GwsState,
  id: string,
  includeTabsContent: boolean,
  suggestionsViewMode?: string,
  includeComments = false,
): JsonObj {
  const doc = st.docs.get(id) as DocBody
  // Whoever may only read a document is told neither its revision nor its suggestions.
  const commenter = may(st, st.files.get(id) as DriveItem, 'commenter')
  return {
    title: doc.title,
    ...(includeTabsContent ? {} : { body: buildDocBody(firstTabOf(doc)) }),
    ...(commenter ? { revisionId: revisionIdOf(doc) } : {}),
    suggestionsViewMode:
      suggestionsViewMode ?? (commenter ? 'SUGGESTIONS_INLINE' : 'PREVIEW_WITHOUT_SUGGESTIONS'),
    documentId: id,
    ...(includeTabsContent ? { tabs: doc.tabs.map((tab, i) => fmtTab(tab, i, null, 0)) } : {}),
    commentsViewMode:
      includeComments && commenter ? 'COMMENTS_VIEW_MODE_INCLUDED' : 'COMMENTS_VIEW_MODE_OMITTED',
  }
}
