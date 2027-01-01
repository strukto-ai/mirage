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

/** Seconds one MCP request may wait for its answer. */
export const TIMEOUT = 300
/** Seconds to wait for an MCP session to end or a command to stop. */
export const CLOSE_TIMEOUT = 5
/** Seconds a server has to say which protocols it speaks before it is taken for an older one, as Python's SDK gives it. */
export const DISCOVER_SECONDS = 10
/** Pages of tools read before the listing is refused. */
export const MAX_PAGES = 64
/** Bytes one MCP reply may carry, and a whole tool listing across its pages. */
export const MAX_REPLY = 16 * 1024 * 1024
/** Tools one MCP server may list. */
export const MAX_TOOLS = 1024
/**
 * The mount's two top directories: every resource but a skill's by its URI,
 * and each skill (a `skill://` resource) by its name.
 */
export const RESOURCES_DIR = 'resources'
export const SKILLS_DIR = 'skills'
export const SKILL_SCHEME = 'skill'
/** The capability a server declares to answer `skills/list` (SEP-2640). */
export const SKILLS_EXTENSION = 'io.modelcontextprotocol/skills'
/**
 * Names a URI part takes that it cannot keep as written: an empty part, the
 * part of a URI that is not a path, a resource that is also a directory's own
 * bytes, and the query and fragment, kept on the last part.
 */
export const EMPTY = '~empty'
export const OPAQUE = '~opaque'
export const VALUE = '~value'
export const SUFFIX = '~suffix'
export const REPLY_TOO_LARGE = `MCP server reply exceeds ${String(MAX_REPLY)} bytes`
export const REPLY_ENCODING = 'MCP server reply uses an encoding the client cannot read'
/** How long a server gets to answer a cancel notice before its request is closed too. */
export const CANCEL_NOTICE_SECONDS = 30
