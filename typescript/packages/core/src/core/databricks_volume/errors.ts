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

import { ApiError, errorBody } from '../api/errors.ts'
import { pickString } from '../../utils/records.ts'

export class DatabricksVolumeCredentialError extends Error {
  constructor(cause: unknown) {
    super('databricks_volume: credential provider failed', { cause })
    this.name = 'DatabricksVolumeCredentialError'
  }
}

export class DatabricksVolumeApiError extends ApiError {
  declare readonly status: number
  readonly errorCode: string | null

  constructor(message: string, status: number, errorCode: string | null = null) {
    super(message, status)
    this.name = 'DatabricksVolumeApiError'
    this.errorCode = errorCode
  }
}

export function isNotFound(exc: unknown): boolean {
  return (
    exc instanceof DatabricksVolumeApiError &&
    (exc.status === 404 ||
      (exc.status === 400 &&
        (exc.errorCode === 'RESOURCE_DOES_NOT_EXIST' || exc.errorCode === 'NOT_FOUND')))
  )
}

export function errorOf(response: Response, text: string): Error {
  const body = errorBody(text)
  return new DatabricksVolumeApiError(
    `databricks_volume: HTTP ${String(response.status)} ${pickString(body, 'message') ?? text}`,
    response.status,
    pickString(body, 'error_code'),
  )
}
