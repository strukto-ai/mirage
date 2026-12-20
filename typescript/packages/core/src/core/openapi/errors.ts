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

/** The spec could not be read or made into a CLI. */
export class OpenAPISpecError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'OpenAPISpecError'
  }
}

/** The service answered a call with an error status or a redirect; an empty body reads `HTTP <status>` alone. */
export class OpenAPIHTTPError extends Error {
  readonly status: number
  readonly body: string

  constructor(status: number, body: string) {
    super(body === '' ? `HTTP ${String(status)}` : `HTTP ${String(status)}: ${body}`)
    this.name = 'OpenAPIHTTPError'
    this.status = status
    this.body = body
  }
}

/** A structured operation failed. Its message is safe for the caller. */
export class OpenAPIRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OpenAPIRequestError'
  }
}
