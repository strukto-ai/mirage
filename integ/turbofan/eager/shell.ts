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

import assert from 'node:assert/strict'
import { parse } from '@struktoai/mirage-core/shell/parse'
import { RSS } from '../../runners/typescript/rss.ts'

const id = 'turbofan_eager_shell'
const line = 'echo hi | wc -l'
const baseline = RSS.baseline(id)
const root = parse(line)
const growth = (RSS.peak(id) - baseline) / (1024 * 1024)

assert.equal(root.type, 'program')
assert.equal(root.error, null)
const result = `${id}: peak RSS grew ${growth.toFixed(1)} MiB`
assert.ok(growth >= 8 && growth <= 112, `${result}, expected [8, 112] MiB`)
process.stdout.write(`${result}\n`)
