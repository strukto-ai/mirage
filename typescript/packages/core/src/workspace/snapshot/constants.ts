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

import type { CLISnapshot } from './types.ts'
import { ToolKey } from './keys.ts'

// What a saved tool is rebuilt from, each with whether a snapshot saves it
// as text or as an object; an entry with none names a CLI.
export const TOOL_SOURCES: readonly (readonly [keyof CLISnapshot, 'string' | 'object'])[] = [
  [ToolKey.MCP, 'object'],
  [ToolKey.GRAPHQL, 'string'],
  [ToolKey.OPENAPI, 'object'],
  [ToolKey.FUNCTIONS, 'string'],
  [ToolKey.PROGRAM, 'string'],
  [ToolKey.SCRIPT, 'object'],
]

// How long a capture (a snapshot, a copy, a clone) waits for the lines
// already running to end before it answers EBUSY.
export const QUIESCE_SECONDS = 30

export const FORMAT_VERSION = 11

export const BLOB_REF_KEY = '__file'
