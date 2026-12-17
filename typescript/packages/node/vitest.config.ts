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
      globalSetup: ['../core/tests/fixtures/simworld_server_setup.ts'],
      // The first fake request can wait up to a minute for a cold launcher.
      hookTimeout: 65_000,
    },
  }),
)
