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

import { defineConfig, mergeConfig } from 'vitest/config'

import { WORKSPACE_SOURCE } from '../core/tests/fixtures/workspace_source.ts'

export default mergeConfig(
  WORKSPACE_SOURCE,
  defineConfig({
    test: {
      environment: 'node',
      include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
      // This package's tests do real I/O: temp directories, Redis connections,
      // and the lazy `redis` import the first case in a worker pays for.
      // Vitest's 5s default is sized for pure computation, and the first Redis
      // test in a file was already marginal under the full 200-file run.
      testTimeout: 15_000,
      // Where a test file finds the run's fakes; it starts none itself.
      globalSetup: ['../core/tests/fixtures/simworld_server_setup.ts'],
      // A file's beforeAll waits for its fake, which `serve`
      // (../core/tests/fixtures/simworld_server.ts) gives 20 s to start: a cold tsx
      // start on a loaded runner can pass vitest's 10 s default, which ended
      // the hook before `serve` could start the fake or say why it failed.
      hookTimeout: 30_000,
    },
  }),
)
