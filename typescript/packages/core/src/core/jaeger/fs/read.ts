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

import type { JaegerAccessor } from '../../../accessor/jaeger.ts'
import type { PathSpec } from '../../../types.ts'
import { asObject, records } from '../../../utils/records.ts'
import { enoent } from '../../../errors/fs.ts'
import { makeRead } from '../../hierarchy/fs/read.ts'
import type { ScopeMatch } from '../../hierarchy/scope.ts'
import { jsonBytes } from '../../render/json.ts'
import { JaegerApiError, fetchOperations, fetchTrace } from '../client.ts'
import { assertService } from './readdir.ts'
import { detectScope } from '../scope.ts'

// A service directory may only serve a trace whose OTLP resources name
// that service, even if the trace has aged out of the listing.
function hasService(trace: Record<string, unknown>, service: string): boolean {
  return records(trace.resourceSpans).some((group) =>
    records(asObject(group.resource).attributes).some(
      (attr) => attr.key === 'service.name' && asObject(attr.value).stringValue === service,
    ),
  )
}

async function readOperations(
  accessor: JaegerAccessor,
  match: ScopeMatch,
  path: PathSpec,
): Promise<Uint8Array> {
  const service = match.slots.service ?? ''
  const listing = await assertService(accessor, service, path.virtual)
  const body = listing.operations.get(service)
  if (body !== undefined) return body.slice()
  const operations = await fetchOperations(accessor.transport, service)
  return jsonBytes(operations)
}

async function readTrace(
  accessor: JaegerAccessor,
  match: ScopeMatch,
  path: PathSpec,
): Promise<Uint8Array> {
  const service = match.slots.service ?? ''
  await assertService(accessor, service, path.virtual)
  let trace: Record<string, unknown>
  try {
    trace = await fetchTrace(accessor.transport, match.slots.trace_id ?? '')
  } catch (err) {
    if (err instanceof JaegerApiError && err.status === 404) throw enoent(path)
    throw err
  }
  // Reading by id would otherwise serve any trace through any service
  // directory, contradicting stat and ls for the same path.
  if (!hasService(trace, service)) throw enoent(path)
  return jsonBytes(trace)
}

export const read = makeRead(detectScope, {
  operations: readOperations,
  trace: readTrace,
})
