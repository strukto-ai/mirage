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

import { GSheetsAccessor } from '../../../accessor/gsheets.ts'
import { GSheetsVFS } from '../../../vfs/gsheets/gsheets.ts'
import { testEditorFiles } from '../../../../tests/core/google/editor.ts'
import { read } from './read.ts'

testEditorFiles({
  name: 'gsheets',
  mime: 'application/vnd.google-apps.spreadsheet',
  suffix: '.gsheet.json',
  route: 'GET /v4/spreadsheets/:id',
  Accessor: GSheetsAccessor,
  VFS: GSheetsVFS,
  read,
})
