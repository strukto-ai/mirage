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

import { parseConfig, schemaBeside } from '../../engine/index.ts'

export const config = parseConfig({
  service: 'drive9',
  schema: schemaBeside(import.meta.url),
  defaultPort: 5120,
  tenantKind: 'pk-column',
  tenantFromBearer: false,
})

export const DEFAULT_TOKEN = 'drive9-integ-token'
export const DEFAULT_FS_ID = 'local'
export const INLINE_THRESHOLD = 50_000
export const DEFAULT_PART_SIZE = 8 * 1024 * 1024
export const MIN_PART_SIZE = 5 * 1024 * 1024
export const MAX_ADAPTIVE_PART_SIZE = 512 * 1024 * 1024
export const MAX_PART_SIZE = 5 * 1024 * 1024 * 1024
export const MAX_MULTIPART_PARTS = 10_000
export const MAX_BATCH_STAT_PATHS = 256
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024 * 1024
export const MAX_PRESIGN_BATCH = 500
export const UPLOAD_TTL_SEC = 3600
