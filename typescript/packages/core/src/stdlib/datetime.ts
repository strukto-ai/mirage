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

/**
 * An instant as `datetime.isoformat()` writes it in UTC: microseconds only when
 * there are any. `digits` are the fraction's own, for one a Date cut to
 * milliseconds.
 */
export function isoformat(
  when: Date,
  digits = String(when.getUTCMilliseconds()).padStart(3, '0'),
): string {
  const micros = digits.padEnd(6, '0')
  const fraction = micros === '000000' ? '' : `.${micros}`
  return `${when.toISOString().slice(0, 19)}${fraction}+00:00`
}
