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

/** Operations one install may hold. */
export const MAX_OPERATIONS = 1024
/** Selections, list wrappers and enum values one operation's answer may take to describe; past it none is. */
export const MAX_ANSWER_NODES = 1_000
/** How many types without an `id`, such as a connection and its edges, a generated operation looks through for the fields it asks for. */
export const MAX_SELECTION_DEPTH = 4
/** Fields a generated operation may ask for or look through, and go over to find them, each with its arguments; past them it looks at no more types. */
export const MAX_SELECTION_FIELDS = 500
export const MAX_SELECTION_LOOKS = 10_000
/** Characters of fields an input that chooses them lists. */
export const FIELDS_CHARS = 1_000
/** The input of a generated operation that chooses the fields it returns, and its name where an argument has that one: no GraphQL name starts with two underscores. */
export const SELECT = 'select'
export const RESERVED_SELECT = '__select'
/** JSON Schema types of GraphQL's own scalars. */
export const SCALARS: ReadonlyMap<string, string> = new Map([
  ['String', 'string'],
  ['ID', 'string'],
  ['Int', 'integer'],
  ['Float', 'number'],
  ['Boolean', 'boolean'],
])
