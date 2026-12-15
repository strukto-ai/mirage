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

import type { JsonValue } from '../../../types.ts'
import { OUTPUT } from './constants.ts'
import { cleaned, described } from './docstring.ts'
import { FunctionsError } from './errors.ts'
import { conversionOf, literalValue, schemaOf } from './schema.ts'
import { readModule } from './syntax.ts'
import { joinedString } from './tokens.ts'
import { type Definition, ParameterKind, type ScriptFunction } from './types.ts'

/**
 * Every public function a Python file defines at its top level, as the command
 * it becomes, held to what an MCP server asks of a tool. The file is read as
 * Python reads it (`readModule`), without running it. A public function is a
 * `def` or `async def` statement at the top level whose name does not open with
 * `_`. Its docstring is the tool's description, and it must have one. Each
 * parameter is a keyword argument: its annotation gives its schema
 * (`schemaOf`), a default makes it optional and, as a literal, is its schema's
 * default, and the docstring's `Args:` section describes it. Throws
 * FunctionsError when the file does not read, binds `print` with a `def` or an
 * import, defines no function or one twice, or a function is decorated, has no
 * docstring, takes `*args`, `**kwargs`, a positional-only parameter or one
 * whose name opens with `_`, or describes in `Args:` a parameter it does not
 * take. Mirrors Python's `scan`.
 */
export function scan(source: string): ScriptFunction[] {
  const module = readModule(source)
  if (module.imports.has(OUTPUT) || module.definitions.some((one) => one.name === OUTPUT)) {
    throw new FunctionsError(
      `the file binds '${OUTPUT}' at its top level, which a call prints its answer with`,
    )
  }
  const found = new Map<string, ScriptFunction>()
  for (const definition of module.definitions) {
    if (definition.name.startsWith('_')) continue
    if (found.has(definition.name)) {
      throw new FunctionsError(`function '${definition.name}' is defined twice`)
    }
    found.set(definition.name, scriptFunction(definition, module.imports))
  }
  if (found.size === 0) throw new FunctionsError('the file defines no functions')
  return [...found.values()]
}

function scriptFunction(
  definition: Definition,
  imports: ReadonlyMap<string, string>,
): ScriptFunction {
  const name = definition.name
  if (definition.decorated) {
    throw new FunctionsError(
      `function '${name}' is decorated, and a decorator can change what it takes`,
    )
  }
  const [description, notes] = described(docstring(definition))
  if (description === '') {
    throw new FunctionsError(
      `function '${name}' has no docstring: its first line is the description an agent reads`,
    )
  }
  const properties: Record<string, JsonValue> = {}
  const required: string[] = []
  const conversions = new Map<string, string>()
  for (const parameter of definition.parameters) {
    if (parameter.kind === ParameterKind.POSITIONAL_ONLY) {
      throw new FunctionsError(
        `function '${name}': takes named arguments only, not positional-only ones`,
      )
    }
    if (parameter.kind === ParameterKind.VAR_POSITIONAL) {
      throw new FunctionsError(
        `function '${name}': takes named arguments only, not *${parameter.name}`,
      )
    }
    if (parameter.kind === ParameterKind.VAR_KEYWORD) {
      throw new FunctionsError(
        `function '${name}': takes named arguments only, not **${parameter.name}`,
      )
    }
    if (parameter.name.startsWith('_')) {
      throw new FunctionsError(`function '${name}': parameter '${parameter.name}' starts with '_'`)
    }
    const schema = schemaOf(parameter.annotation, imports)
    const reference = `{p}args['${parameter.name}']`
    const cast = conversionOf(parameter.annotation, imports, reference)
    if (cast !== reference) conversions.set(parameter.name, `${reference} = ${cast}`)
    const note = notes.get(parameter.name)
    if (note !== undefined) schema.description = note
    if (parameter.default === null) required.push(parameter.name)
    else {
      const value = literalValue(parameter.default)
      if (value !== undefined) schema.default = value
    }
    properties[parameter.name] = schema
  }
  const stray = [...notes.keys()].find((key) => !Object.hasOwn(properties, key))
  if (stray !== undefined) {
    throw new FunctionsError(
      `function '${name}': its docstring describes '${stray}', which it does not take`,
    )
  }
  return {
    name,
    description,
    inputSchema: {
      type: 'object',
      properties,
      ...(required.length > 0 ? { required } : {}),
    },
    awaits: definition.awaits,
    ...(conversions.size > 0 ? { conversions } : {}),
  }
}

function docstring(definition: Definition): string {
  if (definition.docstring === null) return ''
  let text: string | null
  try {
    text = joinedString(definition.docstring)
  } catch (error) {
    throw new FunctionsError(
      `function '${definition.name}': its docstring holds ${(error as Error).message}, which this reader does not decode; write the character itself`,
    )
  }
  return text === null ? '' : cleaned(text)
}
