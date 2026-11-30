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
    // Tests run the CLI in this process (tests/fixtures/run_cli.ts), so the
    // first command that imports a heavy module lazily (a config loader,
    // the server's paths) transforms it inside a test: 2.7 s from a cold
    // cache here, about four times that under CI's coverage.
    test: { testTimeout: 30_000 },
  }),
)
