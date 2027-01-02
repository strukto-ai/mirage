# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========


# Operations one spec may select.
MAX_OPERATIONS = 1024
# Tags the refusal of more names, those with the most operations.
TAGS_NAMED = 10
# Schema nodes one operation's inputs may take with every type written in
# place, about 50 KB; one past it keeps each type once under ``$defs``.
MAX_INLINE_NODES = 2_000
# Schema nodes one operation's inputs may take in all, and its answer's types.
MAX_SCHEMA_NODES = 10_000
MAX_ANSWER_NODES = 500
# Schema nodes all selected operations' inputs may take together, and their
# answers.
MAX_SPEC_NODES = 1_000_000
# Characters of a string that count as one more schema node.
NODE_CHARS = 64
# How deep an operation's schemas may nest, counting each $ref hop.
MAX_SCHEMA_DEPTH = 256
# Schema keys whose values are instance data, never references.
LITERAL_KEYS = frozenset({"example", "examples", "default", "const", "enum"})
# Schema keys that describe a value rather than constrain it.
ANNOTATION_KEYS = frozenset(
    {
        "title",
        "description",
        "default",
        "example",
        "examples",
        "deprecated",
        "readOnly",
        "writeOnly",
    }
)
# Schema keys whose values map names to schemas, any name allowed.
MAP_KEYS = frozenset(
    {
        "properties",
        "patternProperties",
        "dependentSchemas",
        "dependencies",
        "$defs",
        "definitions",
    }
)
# The methods an OpenAPI path item may hold, in the order it lists them.
METHODS = ("get", "put", "post", "delete", "options", "head", "patch", "trace")
# Header params OpenAPI says are ignored; the client sets them itself.
RESERVED_HEADERS = frozenset({"accept", "content-type", "authorization"})
# The parameter styles the CLI writes, by where the parameter goes.
STYLES = {
    "path": frozenset({"simple"}),
    "query": frozenset(
        {"form", "spaceDelimited", "pipeDelimited", "deepObject"}
    ),
    "header": frozenset({"simple"}),
    "cookie": frozenset({"form"}),
}
# The body media types the CLI sends, and how.
JSON_MEDIA = "application/json"
FORM_MEDIA = "application/x-www-form-urlencoded"
MULTIPART_MEDIA = "multipart/form-data"
# The types of text that are not ``text/``, besides those ending ``+xml`` or
# ``+yaml``.
TEXT_MEDIA = frozenset(
    {
        "application/xml",
        "application/yaml",
        "application/x-yaml",
        "application/ndjson",
        "application/x-ndjson",
        "application/jsonl",
        "application/json-seq",
        "application/javascript",
        "application/graphql",
        "application/sql",
    }
)
# What a raw body whose media type is a range (``*/*``, ``image/*``) is
# sent as.
OCTET_MEDIA = "application/octet-stream"
# How --page-all reads a page, every name compared in lower case with only
# its letters and digits: words in a key or parameter that carries the next
# page's position, and in one that carries an earlier page's.
CURSOR_WORDS = ("next", "cursor", "after", "token", "marker", "continuation")
PREVIOUS_WORDS = ("prev", "before", "self", "first")
# Body keys whose false value says the page is the last.
MORE_KEYS = frozenset(
    {
        "hasmore",
        "more",
        "hasnext",
        "hasnextpage",
        "moreresults",
        "hasmoreresults",
    }
)
# Body keys whose list holds a page's records, and keys that never do.
RECORD_KEYS = frozenset(
    {
        "data",
        "items",
        "results",
        "entries",
        "records",
        "rows",
        "entities",
        "payload",
        "content",
        "objects",
        "values",
        "hits",
    }
)
NON_RECORD_KEYS = frozenset(
    {"meta", "metadata", "pagination", "links", "extras", "headers", "errors"}
)
# Query parameters for a page number, an offset, a page size and the last
# record's id; body keys for the current page, the page count and the
# record count.
PAGE_PARAMS = frozenset(
    {"page", "pagenumber", "pageno", "pagenum", "pageindex"}
)
OFFSET_PARAMS = frozenset(
    {"offset", "skip", "start", "startindex", "pageoffset"}
)
SIZE_PARAMS = frozenset(
    {"limit", "pagesize", "perpage", "size", "pagelimit", "maxresults"}
)
START_AFTER_PARAMS = frozenset(
    {"startingafter", "startafter", "after", "afterid", "sinceid"}
)
PAGE_KEYS = frozenset({"page", "currentpage", "pagenumber", "pageindex"})
TOTAL_PAGE_KEYS = frozenset({"totalpages", "pages", "pagecount", "numpages"})
# A body key naming the final page's own number, counted from the first
# page's number rather than from one.
LAST_PAGE_KEYS = frozenset({"lastpage"})
TOTAL_KEYS = frozenset(
    {"total", "totalcount", "totalitems", "totalresults", "totalrecords"}
)
# A cookie's name: an RFC 6265 token.
COOKIE_NAME = r"[!#$%&'*+\-.^_`|~0-9A-Za-z]+"
# A property name every tool API takes: Claude's allows no other, and Claude
# Code drops a tool that has one.
SAFE_NAME = r"[a-zA-Z0-9_.-]{1,64}"
