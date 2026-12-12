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

import { parseConfig, schemaBeside } from '../../kit/index.ts'
import type { PrismaClient } from '../../generated/outlook/index.js'

export type C = PrismaClient

export const config = parseConfig({
  service: 'outlook',
  schema: schemaBeside(import.meta.url),
  defaultPort: 5103,
  tenantKind: 'pk-column',
  tenantFromBearer: true,
})

// Graph's page sizes: a collection answers 10 items unless `$top` asks for
// more, and never more than 1000 in one page.
export const DEFAULT_TOP = 10
export const MAX_TOP = 1000

// The longest `bodyPreview` Graph derives from a body.
export const PREVIEW_CHARS = 255

export const FILE_ATTACHMENT = '#microsoft.graph.fileAttachment'
