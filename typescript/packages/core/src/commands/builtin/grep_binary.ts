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

import type { GrepFlags } from './types.ts'

/**
 * The line grep prints between two context groups, or nothing. GNU separates
 * groups once -A, -B or -C is given, zero included and under -o too (grep
 * 3.11: `grep -A0` prints `--` between two lines that are not neighbours);
 * -c, -l, -L and -q print no lines.
 */
export function groupLine(f: GrepFlags): string {
  if (f.countOnly || f.filesOnly || f.filesWithoutMatch || f.quiet) return ''
  const separator = f.groupSeparator === undefined ? '--' : f.groupSeparator
  if (separator === null || (f.afterContext === null && f.beforeContext === null)) return ''
  return separator + '\n'
}
