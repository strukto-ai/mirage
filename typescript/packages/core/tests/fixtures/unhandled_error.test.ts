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

import { describe, expect, it } from 'vitest'
import { onUnhandledError } from './unhandled_error.ts'

// The text vitest rejects a send with as a worker ends, for `method`.
function pending(method: string): { name: string; message: string } {
  return {
    name: 'EnvironmentTeardownError',
    message: `[vitest-worker]: Closing rpc while "${method}" was pending`,
  }
}

describe('onUnhandledError', () => {
  it('lets a console line lost as its worker ends pass', () => {
    expect(onUnhandledError(pending('onUserConsoleLog'))).toBe(false)
  })

  // Any other send still pending is work a test left running, a module still
  // loading among them, and stays a failure.
  it.each(['fetch', 'onTaskUpdate', 'onUnhandledError'])(
    'fails the run for a pending %s',
    (method) => {
      expect(onUnhandledError(pending(method))).toBe(true)
    },
  )

  it('fails the run for an error of the code under test', () => {
    expect(onUnhandledError(new Error('"onUserConsoleLog"'))).toBe(true)
    expect(onUnhandledError({ message: 'no name' })).toBe(true)
  })
})
