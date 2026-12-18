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
  service: 's3',
  schema: schemaBeside(import.meta.url),
  defaultPort: 5121,
  tenantKind: 'pk-column',
  tenantFromBearer: false,
})

export const DEFAULT_REGION = 'us-east-1'
export const DEFAULT_CONTENT_TYPE = 'application/octet-stream'
export const DEFAULT_MAX_KEYS = 1000
export const S3_XMLNS = 'http://s3.amazonaws.com/doc/2006-03-01/'
