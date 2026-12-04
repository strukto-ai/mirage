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

/**
 * Whether an unhandled error fails the run: every one but a console line
 * lost as its worker ends. vitest sends each line a worker writes to its
 * main process and, as the worker ends, rejects the sends not yet answered.
 * Nothing awaits a console line, so that rejection is unhandled and failed a
 * run whose tests all passed. Code that outlives its test writes such lines:
 * the network gateway serves the connection undici opens again after an
 * aborted request, some 20 ms after the workspace that asked has closed.
 */
export function onUnhandledError(error: { name?: string; message: string }): boolean {
  return !(
    error.name === 'EnvironmentTeardownError' && error.message.includes('"onUserConsoleLog"')
  )
}
