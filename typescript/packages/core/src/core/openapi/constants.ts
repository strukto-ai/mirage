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

/** Operations one spec may select. */
export const MAX_OPERATIONS = 1024
/** Tags the refusal of more names, those with the most operations. */
export const TAGS_NAMED = 10
/**
 * Schema nodes one operation's inputs may take with every type written in
 * place, about 50 KB; one past it keeps each type once under `$defs`.
 */
export const MAX_INLINE_NODES = 2_000
/** Schema nodes one operation's inputs may take in all, and its answer's types. */
export const MAX_SCHEMA_NODES = 10_000
export const MAX_ANSWER_NODES = 500
/** Schema nodes all selected operations' inputs may take together, and their answers. */
export const MAX_SPEC_NODES = 1_000_000
/** Characters of a string that count as one more schema node. */
export const NODE_CHARS = 64
/** How deep an operation's schemas may nest, counting each $ref hop. */
export const MAX_SCHEMA_DEPTH = 256
/** Schema keys whose values are instance data, never references. */
export const LITERAL_KEYS: ReadonlySet<string> = new Set([
  'example',
  'examples',
  'default',
  'const',
  'enum',
])
/** Schema keys that describe a value rather than constrain it. */
export const ANNOTATION_KEYS: ReadonlySet<string> = new Set([
  'title',
  'description',
  'default',
  'example',
  'examples',
  'deprecated',
  'readOnly',
  'writeOnly',
])
/** Schema keys whose values map names to schemas, any name allowed. */
export const MAP_KEYS: ReadonlySet<string> = new Set([
  'properties',
  'patternProperties',
  'dependentSchemas',
  'dependencies',
  '$defs',
  'definitions',
])
/** The methods an OpenAPI path item may hold, in the order it lists them. */
export const METHODS = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
] as const
/** Header params OpenAPI says are ignored; the client sets them itself. */
export const RESERVED_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'content-type',
  'authorization',
])
/** The parameter styles the CLI writes, by where the parameter goes. */
export const STYLES: Readonly<Record<string, ReadonlySet<string>>> = {
  path: new Set(['simple']),
  query: new Set(['form', 'spaceDelimited', 'pipeDelimited', 'deepObject']),
  header: new Set(['simple']),
  cookie: new Set(['form']),
}
/** The body media types the CLI sends. */
export const JSON_MEDIA = 'application/json'
export const FORM_MEDIA = 'application/x-www-form-urlencoded'
export const MULTIPART_MEDIA = 'multipart/form-data'
/** The types of text that are not `text/`, besides those ending `+xml` or `+yaml`. */
export const TEXT_MEDIA: ReadonlySet<string> = new Set([
  'application/xml',
  'application/yaml',
  'application/x-yaml',
  'application/ndjson',
  'application/x-ndjson',
  'application/jsonl',
  'application/json-seq',
  'application/javascript',
  'application/graphql',
  'application/sql',
])
/** What a raw body whose media type is a range (any type, or `image/` with any subtype) is sent as. */
export const OCTET_MEDIA = 'application/octet-stream'
/**
 * How --page-all reads a page, every name compared in lower case with only
 * its letters and digits: words in a key or parameter that carries the next
 * page's position, and in one that carries an earlier page's.
 */
export const CURSOR_WORDS = ['next', 'cursor', 'after', 'token', 'marker', 'continuation'] as const
export const PREVIOUS_WORDS = ['prev', 'before', 'self', 'first'] as const
/** Body keys whose false value says the page is the last. */
export const MORE_KEYS: ReadonlySet<string> = new Set([
  'hasmore',
  'more',
  'hasnext',
  'hasnextpage',
  'moreresults',
  'hasmoreresults',
])
/** Body keys whose list holds a page's records, and keys that never do. */
export const RECORD_KEYS: ReadonlySet<string> = new Set([
  'data',
  'items',
  'results',
  'entries',
  'records',
  'rows',
  'entities',
  'payload',
  'content',
  'objects',
  'values',
  'hits',
])
export const NON_RECORD_KEYS: ReadonlySet<string> = new Set([
  'meta',
  'metadata',
  'pagination',
  'links',
  'extras',
  'headers',
  'errors',
])
/**
 * Query parameters for a page number, an offset, a page size and the last
 * record's id; body keys for the current page, the page count and the record
 * count.
 */
export const PAGE_PARAMS: ReadonlySet<string> = new Set([
  'page',
  'pagenumber',
  'pageno',
  'pagenum',
  'pageindex',
])
export const OFFSET_PARAMS: ReadonlySet<string> = new Set([
  'offset',
  'skip',
  'start',
  'startindex',
  'pageoffset',
])
export const SIZE_PARAMS: ReadonlySet<string> = new Set([
  'limit',
  'pagesize',
  'perpage',
  'size',
  'pagelimit',
  'maxresults',
])
export const START_AFTER_PARAMS: ReadonlySet<string> = new Set([
  'startingafter',
  'startafter',
  'after',
  'afterid',
  'sinceid',
])
export const PAGE_KEYS: ReadonlySet<string> = new Set([
  'page',
  'currentpage',
  'pagenumber',
  'pageindex',
])
export const TOTAL_PAGE_KEYS: ReadonlySet<string> = new Set([
  'totalpages',
  'pages',
  'pagecount',
  'numpages',
])
// A body key naming the final page's own number, counted from the first
// page's number rather than from one.
export const LAST_PAGE_KEYS: ReadonlySet<string> = new Set(['lastpage'])
export const TOTAL_KEYS: ReadonlySet<string> = new Set([
  'total',
  'totalcount',
  'totalitems',
  'totalresults',
  'totalrecords',
])
/** A cookie's name: an RFC 6265 token. */
export const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
/** A property name every tool API takes: Claude's allows no other, and Claude Code drops a tool that has one. */
export const SAFE_NAME = /^[a-zA-Z0-9_.-]{1,64}$/
