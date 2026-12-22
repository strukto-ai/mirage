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

import type { Reply } from '../../engine/index.ts'
import { DEFAULT_CONTENT_TYPE, DEFAULT_SEARCH_LIMIT, SPACE_UNLIMITED } from './config.ts'
import { quota, subtreeSize } from './store.ts'
import type { DavNode, FileSpace } from './store.ts'
import { basename } from '../../engine/index.ts'

const DAV = 'DAV:'
const OC = 'http://owncloud.org/ns'
const SABRE = 'http://sabredav.org/ns'
const SEARCHDAV = 'https://github.com/icewind1991/SearchDAV/ns'
const XML_DECLARATION = '<?xml version="1.0" encoding="utf-8"?>'
const XML_TYPE = 'application/xml; charset=utf-8'

interface Property {
  ns: string
  name: string
}

interface Element extends Property {
  children: Element[]
  text: string
}

const ENTITIES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
}
const UNESCAPED: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(ENTITIES).map(([character, entity]) => [entity, character]),
)

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ENTITIES[character] ?? character)
}

function unescapeXml(value: string): string {
  return value.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);/g, (entity) => {
    const character = UNESCAPED[entity]
    if (character !== undefined) return character
    const point = entity.startsWith('&#x')
      ? parseInt(entity.slice(3, -1), 16)
      : Number(entity.slice(2, -1))
    return point <= 0x10ffff ? String.fromCodePoint(point) : entity
  })
}

export function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase(),
  )
}

export function encodeDavHref(
  runPrefix: string,
  basePrefix: string,
  path: string,
  isDir: boolean,
): string {
  const suffix = path === '/' ? '' : path.split('/').map(encodeSegment).join('/')
  return runPrefix + basePrefix + suffix + (isDir ? '/' : '')
}

function xmlReply(status: number, body: string): Reply {
  return {
    status,
    body: Buffer.from(XML_DECLARATION + body),
    headers: { 'Content-Type': XML_TYPE },
  }
}

const EXCEPTIONS: Readonly<Record<number, string>> = {
  400: 'BadRequest',
  401: 'NotAuthenticated',
  403: 'Forbidden',
  404: 'NotFound',
  405: 'MethodNotAllowed',
  409: 'Conflict',
  412: 'PreconditionFailed',
  500: 'Exception',
}

export function davError(status: number, message: string): Reply {
  const exception =
    status === 500 ? 'Exception' : 'Sabre\\DAV\\Exception\\' + (EXCEPTIONS[status] ?? 'Exception')
  return xmlReply(
    status,
    `<d:error xmlns:d="DAV:" xmlns:s="${SABRE}"><s:exception>${exception}</s:exception><s:message>${escapeXml(message)}</s:message></d:error>`,
  )
}

interface Frame {
  qualified: string
  element: Element
  namespaces: Map<string, string>
}

// DAV request bodies need elements, namespace declarations and text. DTDs and
// entity declarations are refused, and no external XML resources are loaded.
function parseXml(body: Buffer): Element | null {
  const xml = body.toString('utf8').trim()
  const token =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<\/?[\w:.-]+(?:[^<>"']|"[^"]*"|'[^']*')*>|[^<]+/gy
  const root: Element = { ns: '', name: '', children: [], text: '' }
  const stack: Frame[] = [{ qualified: '', element: root, namespaces: new Map() }]
  while (token.lastIndex < xml.length) {
    const value = token.exec(xml)?.[0]
    const frame = stack.at(-1)
    if (value === undefined || frame === undefined) return null
    if (value.startsWith('<?') || value.startsWith('<!--')) continue
    if (value.startsWith('<![CDATA[')) {
      frame.element.text += value.slice(9, -3)
    } else if (value.startsWith('</')) {
      if (frame.qualified !== value.slice(2, -1).trim()) return null
      stack.pop()
    } else if (value.startsWith('<')) {
      const qualified = /^<([\w:.-]+)/.exec(value)?.[1]
      if (qualified === undefined || !/^(?:[\w.-]+:)?[\w.-]+$/.test(qualified)) return null
      const namespaces = new Map(frame.namespaces)
      for (const attr of value
        .slice(qualified.length + 1)
        .matchAll(/\s+([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        const key = attr[1] ?? ''
        if (key === 'xmlns' || key.startsWith('xmlns:')) {
          namespaces.set(key === 'xmlns' ? '' : key.slice(6), unescapeXml(attr[2] ?? attr[3] ?? ''))
        }
      }
      const colon = qualified.indexOf(':')
      const ns = namespaces.get(colon < 0 ? '' : qualified.slice(0, colon))
      if (colon >= 0 && ns === undefined) return null
      const element = { ns: ns ?? '', name: qualified.slice(colon + 1), children: [], text: '' }
      frame.element.children.push(element)
      if (!value.endsWith('/>')) stack.push({ qualified, element, namespaces })
    } else {
      frame.element.text += unescapeXml(value)
    }
  }
  return stack.length === 1 && root.children.length === 1 && root.text.trim() === ''
    ? (root.children[0] ?? null)
    : null
}

function child(element: Element | undefined, name: string, ns = DAV): Element | undefined {
  return element?.children.find((item) => item.ns === ns && item.name === name)
}

function asDav(root: Element | null, name: string): Element | undefined {
  return root?.ns === DAV && root.name === name ? root : undefined
}

const CORE_PROPERTIES = [
  'getlastmodified',
  'getcontentlength',
  'resourcetype',
  'getetag',
  'getcontenttype',
]
const SEARCH_PROPERTIES = ['resourcetype', 'getcontentlength', 'getlastmodified']

export function requestedProperties(body: Buffer): Property[] | 'all' | null {
  if (body.toString('utf8').trim() === '') return 'all'
  const root = asDav(parseXml(body), 'propfind')
  if (child(root, 'allprop') !== undefined) return 'all'
  return child(root, 'prop')?.children ?? null
}

export function requestedMtime(body: Buffer): number | null {
  const root = asDav(parseXml(body), 'propertyupdate')
  const text = child(child(child(root, 'set'), 'prop'), 'lastmodified')?.text.trim()
  if (text === undefined || !/^-?\d+$/.test(text)) return null
  const mtime = Number(text)
  return Math.abs(mtime) <= 8.64e12 ? mtime : null
}

export interface SearchQuery {
  href: string
  depth: number
  limit: number
  offset: number
}

function searchNumber(text: string | undefined, fallback: number): number {
  const value = Number(text)
  return text !== '' && Number.isSafeInteger(value) && value >= 0 ? value : fallback
}

export function requestedSearch(body: Buffer): SearchQuery | null {
  const root = asDav(parseXml(body), 'searchrequest')
  const search = child(root, 'basicsearch')
  const scope = child(child(search, 'from'), 'scope')
  const href = child(scope, 'href')?.text.trim()
  if (!href) return null
  const limit = child(search, 'limit')
  return {
    href,
    depth: searchNumber(child(scope, 'depth')?.text.trim(), Infinity),
    limit: searchNumber(child(limit, 'nresults')?.text.trim(), DEFAULT_SEARCH_LIMIT),
    offset: searchNumber(
      (child(limit, 'firstresult', SEARCHDAV) ?? child(limit, 'firstresult'))?.text.trim(),
      0,
    ),
  }
}

export function httpDate(seconds: number): string {
  return new Date(seconds * 1000).toUTCString()
}

export function quotedEtag(etag: string): string {
  return `"${etag}"`
}

function propertyTag({ ns, name }: Property, value?: string): string {
  const tag = ns === DAV ? 'd:' + name : ns === OC ? 'oc:' + name : name
  const xmlns = ns === DAV || ns === OC ? '' : ` xmlns="${escapeXml(ns)}"`
  return value ? `<${tag}${xmlns}>${value}</${tag}>` : `<${tag}${xmlns}/>`
}

function propertyValue(
  property: Property,
  node: DavNode,
  space: FileSpace,
  quotaUsed: () => number,
): string | null {
  if (property.ns === OC) {
    if (property.name === 'size')
      return String(node.isDir ? subtreeSize(space, node.path) : node.size)
    if (property.name === 'checksums') {
      if (node.isDir || !node.checksums) return null
      return `<oc:checksum>${escapeXml(node.checksums)}</oc:checksum>`
    }
    return null
  }
  if (property.ns !== DAV) return null
  switch (property.name) {
    case 'getlastmodified':
      return httpDate(node.mtime)
    case 'getcontentlength':
      return node.isDir ? null : String(node.size)
    case 'resourcetype':
      return node.isDir ? '<d:collection/>' : ''
    case 'getetag':
      return quotedEtag(node.etag)
    case 'getcontenttype':
      return node.isDir ? null : escapeXml(node.contentType ?? DEFAULT_CONTENT_TYPE)
    case 'displayname':
      return escapeXml(basename(node.path))
    case 'quota-used-bytes':
      return node.isDir
        ? String(node.path === '/' ? quotaUsed() : subtreeSize(space, node.path))
        : null
    case 'quota-available-bytes': {
      if (!node.isDir) return null
      const capacity = quota(space)
      return String(capacity === null ? SPACE_UNLIMITED : Math.max(0, capacity - quotaUsed()))
    }
    default:
      return null
  }
}

function propstat(properties: string[], status: string): string {
  if (properties.length === 0) return ''
  return `<d:propstat><d:prop>${properties.join('')}</d:prop><d:status>HTTP/1.1 ${status}</d:status></d:propstat>`
}

function response(href: string, found: string[], missing: string[] = []): string {
  return `<d:response><d:href>${escapeXml(href)}</d:href>${propstat(found, '200 OK')}${propstat(missing, '404 Not Found')}</d:response>`
}

function multistatus(responses: string[]): Reply {
  return xmlReply(
    207,
    `<d:multistatus xmlns:d="DAV:" xmlns:oc="${OC}">${responses.join('')}</d:multistatus>`,
  )
}

export function propertyResponse(
  space: FileSpace,
  nodes: DavNode[],
  href: (node: DavNode) => string,
  properties: Property[] | 'all' | 'search',
): Reply {
  let used: number | undefined
  const quotaUsed = (): number => (used ??= subtreeSize(space, '/'))
  const implicit = typeof properties === 'string'
  const requested = implicit
    ? (properties === 'all' ? CORE_PROPERTIES : SEARCH_PROPERTIES).map((name) => ({
        ns: DAV,
        name,
      }))
    : properties
  return multistatus(
    nodes.map((node) => {
      const found: string[] = []
      const missing: string[] = []
      for (const property of requested) {
        const value = propertyValue(property, node, space, quotaUsed)
        if (value !== null) found.push(propertyTag(property, value))
        else if (!implicit) missing.push(propertyTag(property))
      }
      return response(href(node), found, missing)
    }),
  )
}

export function patchedResponse(href: string): Reply {
  return multistatus([response(href, ['<d:lastmodified/>'])])
}

export function uploadResponse(
  href: string,
  mtime: number,
  chunks: { href: string; size: number }[],
): Reply {
  const modified = `<d:getlastmodified>${httpDate(mtime)}</d:getlastmodified>`
  return multistatus([
    response(href, ['<d:resourcetype><d:collection/></d:resourcetype>', modified]),
    ...chunks.map((chunk) =>
      response(chunk.href, [
        '<d:resourcetype/>',
        modified,
        `<d:getcontentlength>${String(chunk.size)}</d:getcontentlength>`,
      ]),
    ),
  ])
}
