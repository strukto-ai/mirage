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

import type { Json } from './odata.ts'
import type { GroupRow, NotebookRow, PageRow, SectionRow } from './store.ts'

const WEB = 'https://onenote.fake'

function flag(value: number | boolean): boolean {
  return value === true || value === 1
}

function links(kind: string, id: string): Json {
  const href = `${WEB}/${kind}/${encodeURIComponent(id)}`
  return { oneNoteClientUrl: { href: `onenote:${href}` }, oneNoteWebUrl: { href } }
}

// `base` is the OneNote root the request came in under, such as
// http://127.0.0.1:5105/me/onenote, which every self link hangs off.
export function notebookJson(base: string, row: NotebookRow): Json {
  const self = `${base}/notebooks/${encodeURIComponent(row.id)}`
  return {
    id: row.id,
    self,
    createdDateTime: row.createdDateTime,
    lastModifiedDateTime: row.lastModifiedDateTime,
    displayName: row.displayName,
    isDefault: flag(row.isDefault),
    userRole: 'Owner',
    isShared: false,
    sectionsUrl: `${self}/sections`,
    sectionGroupsUrl: `${self}/sectionGroups`,
    links: links('notebooks', row.id),
  }
}

export function groupJson(base: string, row: GroupRow): Json {
  const self = `${base}/sectionGroups/${encodeURIComponent(row.id)}`
  return {
    id: row.id,
    self,
    createdDateTime: row.createdDateTime,
    lastModifiedDateTime: row.lastModifiedDateTime,
    displayName: row.displayName,
    sectionsUrl: `${self}/sections`,
    sectionGroupsUrl: `${self}/sectionGroups`,
  }
}

export function sectionJson(base: string, row: SectionRow): Json {
  const self = `${base}/sections/${encodeURIComponent(row.id)}`
  return {
    id: row.id,
    self,
    createdDateTime: row.createdDateTime,
    lastModifiedDateTime: row.lastModifiedDateTime,
    displayName: row.displayName,
    isDefault: flag(row.isDefault),
    pagesUrl: `${self}/pages`,
    links: links('sections', row.id),
  }
}

// A page's level and its order in its section come only when the listing
// asks with pagelevel=true.
export function pageJson(base: string, row: PageRow, order: number | null): Json {
  const self = `${base}/pages/${encodeURIComponent(row.id)}`
  const json: Json = {
    id: row.id,
    self,
    createdDateTime: row.createdDateTime,
    lastModifiedDateTime: row.lastModifiedDateTime,
    title: row.title,
    createdByAppId: '',
    contentUrl: `${self}/content`,
    links: links('pages', row.id),
  }
  if (order !== null) {
    json.level = row.level
    json.order = order
  }
  return json
}

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

// OneNote stamps a page's creation in local time to the ten-millionth of a
// second, with no zone.
function createdStamp(at: string): string {
  const hit = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?/.exec(at)
  if (hit === null) return at
  return `${hit[1] ?? ''}.${(hit[2] ?? '').padEnd(7, '0').slice(0, 7)}`
}

// A page's content as OneNote renders it: the head names the page, and the
// body holds one outline with the page's own HTML.
export function pageHtml(row: PageRow): string {
  const head = [
    '<html lang="en-US">',
    '\t<head>',
    `\t\t<title>${escapeHtml(row.title)}</title>`,
    '\t\t<meta http-equiv="Content-Type" content="text/html; charset=utf-8" />',
    `\t\t<meta name="created" content="${createdStamp(row.createdDateTime)}" />`,
    '\t</head>',
    '\t<body data-absolute-enabled="true" style="font-family:Calibri;font-size:11pt">',
  ]
  const outline =
    row.body === ''
      ? []
      : [
          `\t\t<div id="div:{${String(row.seq)}}{1}" data-id="_default" style="position:absolute;left:48px;top:120px;width:624px">`,
          ...row.body.split('\n').map((line) => `\t\t\t${line}`),
          '\t\t</div>',
        ]
  return [...head, ...outline, '\t</body>', '</html>', ''].join('\n')
}
