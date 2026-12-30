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

import type { Sim } from '../../engine/index.ts'
import { config } from './config.ts'
import { buildLedger } from './ledger.ts'
import { quickbooksRoutes } from './routes.ts'

export const quickbooksSim: Sim = {
  config,
  seedRoots: { companies: 'QuickBooksCompany', records: 'QuickBooksRecord' },
  routes: quickbooksRoutes,
  afterRows: (sql, tenant) => {
    buildLedger(sql, tenant)
  },
}
