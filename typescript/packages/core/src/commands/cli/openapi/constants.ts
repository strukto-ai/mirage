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

export const NAME = 'openapi'
/** Characters of an operation's schema its --help shows before cutting it. */
export const HELP_LIMIT = 16384
/** Methods that change nothing on the service. */
export const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS'])
/**
 * The options a GET operation gains to read every page, and the pages
 * --page-all reads when --max-pages is not given.
 */
export const PAGE_ALL = '--page-all'
export const MAX_PAGES_OPTION = '--max-pages'
export const MAX_PAGES = 10
