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

import { DatabaseSync } from "node:sqlite";
import {
  VFS,
  eisdir,
  enoent,
  enotdir,
  FileStat,
  FileType,
  MissingPathError,
  PathSpec,
  Workspace,
  type FileRead,
  type FileSearchQuery,
  type ReadDirOptions,
} from "@struktoai/mirage-node";
import { DirListing } from "@struktoai/mirage-core/types";

const db = new DatabaseSync(":memory:");
// This fixed catalog includes every directory. Only directories have a null body.
db.exec(`
CREATE TABLE nodes (path TEXT PRIMARY KEY, parent TEXT, body TEXT);
CREATE VIEW entries AS SELECT path, parent, body IS NULL AS directory FROM nodes;
INSERT INTO nodes VALUES
  ('', NULL, NULL),
  ('team', '', NULL),
  ('team/a.txt', 'team', 'invoice A' || char(10)),
  ('team/b.txt', 'team', 'invoice B' || char(10)),
  ('team/old', 'team', NULL),
  ('team/old/c.txt', 'team/old', 'receipt C' || char(10));
`);

type Row = { path: string; parent: string | null; directory: number };
const encode = new TextEncoder();
function metadata(row: Row) {
  return new FileStat({
    name: row.path.split("/").at(-1) || "/",
    type: row.directory ? FileType.DIRECTORY : FileType.FILE,
  });
}

class Catalog extends VFS {
  override readonly name = "catalog";
  // The query covers every file in this UTF-8 catalog.
  override readonly unsearchable: readonly string[] = [];

  private lookup(path: PathSpec) {
    const row = db.prepare("SELECT * FROM entries WHERE path = ?").get(path.vfsPath) as
      | Row
      | undefined;
    if (!row) throw enoent(path);
    return row;
  }

  override async stat(path: PathSpec) {
    return metadata(this.lookup(path));
  }

  override async read(path: PathSpec) {
    const row = db.prepare("SELECT body FROM nodes WHERE path = ?").get(path.vfsPath);
    if (!row) throw enoent(path);
    if (row.body === null) throw eisdir(path);
    return encode.encode(String(row.body));
  }

  override async readdir(path: PathSpec, options?: ReadDirOptions) {
    const key = path.vfsPath;
    if (key || (options?.remainingDepth ?? 1) < 2) {
      const rows = db.prepare("SELECT * FROM entries WHERE parent = ?").all(key) as Row[];
      if (!rows.length && !this.lookup(path).directory) throw enotdir(path);
      return rows.map(metadata);
    }

    // Fetch two levels together. Deeper folders still use ordinary readdir.
    const rows = db
      .prepare(
        "SELECT * FROM entries WHERE parent = '' OR parent IN (SELECT path FROM nodes WHERE parent = '')",
      )
      .all() as Row[];
    const entries = rows.filter((row) => row.parent === "");
    const seeds = new Map<string, FileStat[]>();
    for (const row of entries) {
      if (row.directory) seeds.set(row.path, []);
    }
    for (const row of rows) {
      if (row.parent) seeds.get(row.parent)!.push(metadata(row));
    }
    return new DirListing({ entries: entries.map(metadata), seeds });
  }

  override async *readMany(
    paths: readonly PathSpec[],
    options: { firstLines?: number; lastLines?: number; inlineBytes?: number },
  ): AsyncIterable<FileRead | MissingPathError> {
    const sizes = options.firstLines === 0;
    if (
      !paths.length ||
      (options.firstLines !== undefined && !sizes) ||
      options.lastLines !== undefined
    )
      return;
    // Keep a row for each request, including misses. For wc -c return
    // the UTF-8 byte length without copying file bodies into JavaScript.
    const rows = db
      .prepare(`
        SELECT wanted.key, nodes.path,
               CASE WHEN ? THEN length(CAST(body AS BLOB))
                    ELSE CAST(body AS BLOB) END AS value
        FROM json_each(?) AS wanted
        LEFT JOIN nodes ON nodes.path = wanted.value
      `)
      .iterate(Number(sizes), JSON.stringify(paths.map((p) => p.vfsPath)));
    let left = options.inlineBytes ?? Infinity;
    for (const row of rows) {
      const path = paths[Number(row.key)];
      if (row.path === null) yield new MissingPathError(path);
      else if (row.value === null) continue; // A directory, left to stat.
      else if (typeof row.value === "number") {
        const name = path.vfsPath.split("/").at(-1)!;
        const stat = new FileStat({ name, type: FileType.FILE, size: row.value });
        yield { path, data: new Uint8Array(), stat };
      } else if (row.value instanceof Uint8Array && row.value.length <= left) {
        left -= row.value.length;
        yield { path, data: row.value };
      }
    }
  }

  override searchFiles(scope: PathSpec, query: FileSearchQuery) {
    const [term] = query.texts;
    if (
      scope.vfsPath ||
      query.ignoreCase ||
      query.wholeWord ||
      query.texts.length !== 1 ||
      !term ||
      !/^[A-Za-z0-9]+$/.test(term)
    )
      return null;
    return this.candidates(scope, term);
  }

  private async *candidates(scope: PathSpec, term: string) {
    // SQLite supplies possible matches. The builtin checks the full expression.
    for (const row of db.prepare("SELECT path FROM nodes WHERE instr(body, ?) > 0").iterate(term)) {
      const key = String(row.path);
      yield { path: PathSpec.fromStrPath(scope.child(key), key) };
    }
  }
}

async function showLimits(
  walk: number,
  search: number,
  cases: [command: string, status: number, output: string, limit?: string][],
) {
  console.log(`walk_limit=${walk} search_limit=${search}`);
  for (const [command, status, output, limit] of cases) {
    // Start cold so one command cannot warm the next one's listings.
    const catalog = new Catalog();
    catalog.walkLimit = walk;
    catalog.searchLimit = search;
    const ws = new Workspace({ "/db": catalog });
    try {
      const { exitCode, stdoutText, stderrText } = await ws.shell(command);
      console.log(`$ ${command}\n${stdoutText}${stderrText}exit ${exitCode}`);
      if (
        exitCode !== status ||
        stdoutText !== output ||
        (limit ? !stderrText.includes(limit) : stderrText !== "")
      ) {
        throw new Error(`Unexpected result for ${command}`);
      }
    } finally {
      await ws.close();
    }
  }
}

async function main() {
  if (process.argv.includes("--limits")) {
    const first = "/db/team/a.txt:invoice A\n";
    const both = first + "/db/team/b.txt:invoice B\n";
    await showLimits(0, 500, [
      ["cat /db/team/a.txt", 0, "invoice A\n"],
      ["rg invoice /db/team/a.txt", 0, "invoice A\n"],
      ["find /db -maxdepth 1", 1, "/db\n", "walk_limit"],
      ["rg invoice /db", 2, both, "walk_limit"],
    ]);
    await showLimits(1000, 1, [
      ["rg invoice /db", 2, first, "search_limit"],
      ["rg -i invoice /db", 0, both],
    ]);
    return;
  }

  const ws = new Workspace({ "/db": new Catalog() });
  try {
    for (const command of [
      "find /db -maxdepth 3 -type f",
      "cat /db/team/a.txt /db/team/b.txt",
      "rg invoice /db",
      "rg -i RECEIPT /db",
    ]) {
      const result = await ws.shell(command);
      if (result.exitCode || result.stderrText) throw new Error(result.stderrText || command);
      console.log(`$ ${command}\n${result.stdoutText.trimEnd()}`);
    }
  } finally {
    await ws.close();
  }
}

try {
  await main();
} finally {
  db.close();
}
