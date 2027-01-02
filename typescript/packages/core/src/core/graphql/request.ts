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

import type { JsonObject, JsonValue } from '../../types.ts'
import { isRecord } from '../../utils/records.ts'
import { RESERVED_SELECT, SELECT } from './constants.ts'
import type { GraphQLOperation } from './types.ts'

/**
 * What one call sends: the operation, asking for the fields its `select` input
 * names when it has one, and its variables. Throws an Error for a `select`
 * that is not a list of fields.
 */
export async function requestOf(
  operation: GraphQLOperation,
  args: Readonly<Record<string, JsonValue>>,
): Promise<{ document: string; variables: JsonObject }> {
  const { document, selection, inputSchema } = operation
  if (selection === null) return { document, variables: args }
  const { properties } = inputSchema
  const reserved = isRecord(properties) && Object.hasOwn(properties, RESERVED_SELECT)
  const key = reserved ? RESERVED_SELECT : SELECT
  const given = args[key]
  let fields = selection
  if (typeof given === 'string') {
    const { selectionText } = await import('./selection.ts')
    try {
      fields = selectionText(given)
    } catch (error) {
      throw new Error(`${key}: ${(error as Error).message}`, { cause: error })
    }
  }
  const variables = Object.fromEntries(Object.entries(args).filter(([name]) => name !== key))
  return { document: `${document} ${fields} }`, variables }
}
