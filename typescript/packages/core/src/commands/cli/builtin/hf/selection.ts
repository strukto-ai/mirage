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

// Path filtering follows huggingface_hub 1.16.4 (Apache-2.0; see
// licenses/third_party/huggingface_hub.txt).

import { GITATTRIBUTES } from '../../../../core/hf_hub/constants.ts'
import type { TreeEntry } from '../../../../core/hf_hub/tree_entry.ts'
import { fnmatchcase } from '../../../../utils/fnmatch.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'

/** The file paths of a tree, sorted, its directories left out. */
export function repoFiles(tree: Map<string, TreeEntry>): string[] {
  return [...tree.entries()]
    .filter(([, entry]) => entry.type !== 'directory')
    .map(([path]) => path)
    .sort(compareCodePoints)
}

/**
 * Keep the repo paths an allowlist and a denylist of upstream patterns admit.
 *
 * huggingface_hub's `filter_repo_objects`, the one rule its `--include`,
 * `--exclude` and `--delete` share: a pattern is a CPython fnmatch glob over
 * the whole path, so `*` crosses a `/` (`data/*.json` holds
 * `data/sub/x.json`), `[^a]` is `^` or `a` rather than bash's negation, and a
 * pattern ending in `/` names a folder and matches everything under it. An
 * empty list puts no constraint on the paths.
 */
export function filterRepoPaths(
  paths: readonly string[],
  include: readonly string[],
  exclude: readonly string[] = [],
): string[] {
  const allow = include.map(folderWildcard)
  const deny = exclude.map(folderWildcard)
  return paths.filter(
    (path) =>
      (allow.length === 0 || allow.some((pattern) => fnmatchcase(path, pattern))) &&
      !deny.some((pattern) => fnmatchcase(path, pattern)),
  )
}

function folderWildcard(pattern: string): string {
  return pattern.endsWith('/') ? `${pattern}*` : pattern
}

/**
 * The repo files a set of deletion patterns names, as upstream computes them.
 *
 * huggingface_hub's `_prepare_folder_deletions`: the patterns match the
 * repository's listing, not paths of their own, so `**` or `*.txt` deletes the
 * files it matches and a pattern matching nothing deletes nothing. They match
 * relative to `pathInRepo`, the folder an upload lands in (normalized: no
 * leading or trailing slash, '' for the root), and `.gitattributes` always
 * survives, because the Hub needs it to serve the repo.
 */
export function deletionsFor(
  files: readonly string[],
  patterns: readonly string[],
  pathInRepo = '',
): string[] {
  if (patterns.length === 0) return []
  const folder = pathInRepo === '' ? '' : `${pathInRepo}/`
  const relative = new Map<string, string>()
  for (const file of files) {
    if (file.startsWith(folder)) relative.set(file.slice(folder.length), file)
  }
  return filterRepoPaths([...relative.keys()], patterns)
    .map((rel) => relative.get(rel) ?? rel)
    .filter((file) => file !== GITATTRIBUTES)
}
