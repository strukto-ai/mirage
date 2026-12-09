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

import { defineConfig } from 'tsup'
import { BASE } from '../../tsup.base.config.ts'

export default defineConfig({
  ...BASE,
  entry: [
    'src/index.ts',
    'src/bin/daemon.ts',
    'src/paths.ts',
    'src/env.ts',
    'src/daemon_config.ts',
    'src/resources/files.ts',
    'src/vfs_calls.ts',
    'src/io_serde.ts',
    'src/host_validation_constants.ts',
    'src/workspace_config.ts',
    'src/auth/config.ts',
    'src/auth/storage.ts',
    'src/auth/middleware.ts',
    'src/api.ts',
    'src/routes.ts',
    'src/errors.ts',
    'src/registry.ts',
    'src/routers/e2b.ts',
    'src/ssh/config.ts',
    'src/ssh/constants.ts',
    'src/ssh/keys.ts',
    'src/ssh/stream.ts',
    'src/ssh/codex.ts',
    'src/ssh/relay.ts',
    'src/ssh/server.ts',
    'src/mcp/index.ts',
    'src/rpc/index.ts',
    'src/acp/index.ts',
  ],
  platform: 'node',
})
