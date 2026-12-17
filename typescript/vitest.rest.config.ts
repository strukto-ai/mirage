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

import { defaultInclude, defineConfig, mergeConfig } from 'vitest/config'

import { restPackages } from './package.json'
import { WORKSPACE_SOURCE } from './packages/core/tests/fixtures/workspace_source.ts'

// Share the transform cache while keeping each test file in its own fork.
const include = restPackages.flatMap((pkg) =>
  defaultInclude.map((pattern) => `packages/${pkg}/${pattern}`),
)

export default mergeConfig(
  WORKSPACE_SOURCE,
  defineConfig({
    test: {
      include,
      globalSetup: ['packages/core/tests/fixtures/simworld_server_setup.ts'],
      testTimeout: 15_000,
      hookTimeout: 65_000,
      // Use every runner core instead of leaving one idle for Vitest's main process.
      maxWorkers: '100%',
      coverage: { include: restPackages.map((pkg) => `packages/${pkg}/src/**/*.ts`) },
    },
  }),
)
