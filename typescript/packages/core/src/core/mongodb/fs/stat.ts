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

import type { MongoDBAccessor } from '../../../accessor/mongodb.ts'
import { makeStat } from '../../hierarchy/fs/stat.ts'
import { EXTRAS, databaseGuard, entityGuard } from './readdir.ts'
import { detectScope } from '../scope.ts'

export const stat = makeStat<MongoDBAccessor>(detectScope, {
  guards: {
    database: databaseGuard,
    kind_dir: databaseGuard,
    database_json: databaseGuard,
    schema_json: entityGuard,
    entity: entityGuard,
    documents: entityGuard,
  },
  extras: EXTRAS,
})
