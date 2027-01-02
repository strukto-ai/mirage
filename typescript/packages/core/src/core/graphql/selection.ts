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

import { Kind } from 'graphql/language/kinds.js'
import { parse } from 'graphql/language/parser.js'
import { print } from 'graphql/language/printer.js'

/**
 * The fields a caller asks for as one GraphQL selection, its outer braces
 * given or not. Throws an Error for text that is not GraphQL, or that closes
 * the selection to ask for more than its fields.
 */
export function selectionText(text: string): string {
  const fields = /^\s*\{([\s\S]*)\}\s*$/.exec(text)?.[1] ?? text
  const { definitions } = parse(`{ of {\n${fields}\n} }`, { noLocation: true })
  const [operation] = definitions
  const [field, ...others] =
    definitions.length === 1 && operation?.kind === Kind.OPERATION_DEFINITION
      ? operation.selectionSet.selections
      : []
  if (others.length > 0 || field?.kind !== Kind.FIELD || field.selectionSet === undefined)
    throw new Error('not one list of fields')
  return print(field.selectionSet)
}
