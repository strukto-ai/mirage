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

/** The selected runtime cannot interpret this execution request. */
export class UnsupportedExecutionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsupportedExecutionError'
  }
}

/**
 * A function a program called failed: its line exited non-zero, or its
 * arguments could not be spelled as one. Mirrors Python's `FunctionError`.
 */
export class FunctionError extends Error {
  /**
   * @param tool the function.
   * @param message what the line said, or why there was none.
   */
  constructor(
    readonly tool: string,
    message: string,
  ) {
    super(message)
    this.name = 'FunctionError'
  }
}

/** No quickjs module could be found or fetched where the runtime looks. */
export class QuickJsUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'QuickJsUnavailableError'
  }
}
