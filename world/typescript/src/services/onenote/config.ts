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
import type { PrismaClient } from '../../generated/onenote/index.js'

export type C = PrismaClient

export const config = parseConfig({
  service: 'onenote',
  schema: schemaBeside(import.meta.url),
  defaultPort: 5105,
  tenantKind: 'pk-column',
  tenantFromBearer: true,
})

// A section's pages come 20 to a page unless $top asks for more, at most
// 100, as Graph answers them.
export const PAGES_TOP = 20
export const PAGES_MAX_TOP = 100
