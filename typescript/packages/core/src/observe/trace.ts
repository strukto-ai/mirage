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

import { context, trace, SpanStatusCode, type Attributes, type Span } from '@opentelemetry/api'
import { createAsyncContext } from '../utils/async_context.ts'
import { TRACER_NAME } from './constants.ts'

const privateScope = createAsyncContext<boolean>()

/** A nested line in this operation may contain generated code or tool arguments. */
export function privateOperation(): boolean {
  return privateScope.getStore() === true
}

/** Record a failure without quoting input or exception text. */
export function failOperation(span: Span): void {
  span.setAttribute('mirage.operation.failed', true)
  span.setStatus({ code: SpanStatusCode.ERROR })
}

/** Parent an operation's work, recording only its fixed name, safe metadata and outcome. */
export async function operationSpan<T>(
  name: string,
  attributes: Attributes,
  run: (span: Span) => Promise<T>,
): Promise<T> {
  const span = trace.getTracer(TRACER_NAME).startSpan(name, { attributes })
  const active = trace.setSpan(context.active(), span)
  const guarded =
    name === 'code.execute' || (name === 'tool.call' && attributes['mirage.tool.name'] !== 'shell')
  const invoke = () => context.with(active, run, undefined, span)
  try {
    return await (guarded ? privateScope.run(true, invoke) : invoke())
  } catch (error) {
    failOperation(span)
    throw error
  } finally {
    span.end()
  }
}
