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

// U+2215, what a '/' in a Drive name lists as.
export const SLASH = '∕'

// Docs, Sheets and Slides: rendered to JSON rather than downloaded, and
// carrying no content hash.
export const NATIVE_RESOURCE_TYPES: ReadonlySet<string> = new Set([
  'gdrive/gdoc',
  'gdrive/gsheet',
  'gdrive/gslide',
])

export const PARENTS_PER_QUERY = 40
