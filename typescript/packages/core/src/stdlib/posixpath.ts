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

/** What comes before a path's last slash, empty for a name with none. */
export function dirname(path: string): string {
  const at = path.lastIndexOf('/')
  if (at === -1) return ''
  return at === 0 ? '/' : path.slice(0, at)
}

/** A path cut before the extension of its last name; the dots a name opens with start none. */
export function splitext(path: string): [root: string, extension: string] {
  let name = path.lastIndexOf('/') + 1
  while (path[name] === '.') name += 1
  const at = path.lastIndexOf('.')
  return at > name ? [path.slice(0, at), path.slice(at)] : [path, '']
}

/** How to reach `target` from the folder `start`, both absolute and with no `..` in them. */
export function relpath(target: string, start: string): string {
  const to = target.split('/').filter(Boolean)
  const from = start.split('/').filter(Boolean)
  let shared = 0
  while (shared < to.length && shared < from.length && to[shared] === from[shared]) shared += 1
  const parts = [...from.slice(shared).map(() => '..'), ...to.slice(shared)]
  return parts.length > 0 ? parts.join('/') : '.'
}
