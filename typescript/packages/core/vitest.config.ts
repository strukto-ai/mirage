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

import { defineConfig } from 'vitest/config'

import { onUnhandledError } from './tests/fixtures/unhandled_error.ts'
import { V8_FLAGS } from './tests/fixtures/v8_flags.ts'

export default defineConfig({
  test: {
    // A console line lost as a worker ends fails no run.
    onUnhandledError,
    // A pyodide worker thread's wasm wrappers abort no fork (v8_flags.ts).
    execArgv: V8_FLAGS,
    // Where a test file finds the run's fakes; it starts none itself.
    globalSetup: ['tests/fixtures/simworld_server_setup.ts'],
    // A file's beforeAll waits for its fake, which `serve`
    // (tests/fixtures/simworld_server.ts) gives 20 s to start: a cold tsx start under
    // coverage on a loaded 4-core runner can pass vitest's 10 s default, which
    // ended the hook before `serve` could start the fake or say why it failed.
    hookTimeout: 30_000,
    // vitest's default leaves one CPU to its main process, which only
    // transforms and reports, so on a 4-core runner a quarter of this, the
    // longest test leg, sat idle.
    maxWorkers: '100%',
    // A commit starts `git maintenance run --auto`, and on a recent git (seen
    // on 2.56) its `.git/objects/maintenance.lock` is still there when the
    // commit returns and goes a moment later. A test that copies the
    // repository into a workspace then lists a file that is gone before it
    // reads it. No test wants that run, so the real git every test starts
    // has it off.
    env: {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'maintenance.auto',
      GIT_CONFIG_VALUE_0: 'false',
    },
  },
})
