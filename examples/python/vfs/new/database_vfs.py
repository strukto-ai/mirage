# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import asyncio
import json
import sqlite3
import sys
from contextlib import closing

from mirage import (
    VFS,
    FileEntry,
    FileRead,
    FileStat,
    FileType,
    MissingPathError,
    PathSpec,
    ReadDirOptions,
    Workspace,
)
from mirage.types import DirListing

# This fixed catalog includes every directory. Only directories have a null body.
CATALOG = """
CREATE TABLE nodes (path TEXT PRIMARY KEY, parent TEXT, body TEXT);
CREATE VIEW entries AS SELECT path, parent, body IS NULL AS directory FROM nodes;
INSERT INTO nodes VALUES
  ('', NULL, NULL),
  ('team', '', NULL),
  ('team/a.txt', 'team', 'invoice A' || char(10)),
  ('team/b.txt', 'team', 'invoice B' || char(10)),
  ('team/old', 'team', NULL),
  ('team/old/c.txt', 'team/old', 'receipt C' || char(10));
"""


def metadata(row: sqlite3.Row) -> FileStat:
    return FileStat(
        name=row["path"].rsplit("/", 1)[-1] or "/",
        type=FileType.DIRECTORY if row["directory"] else FileType.FILE,
    )


class Catalog(VFS):
    name = "catalog"
    # The query covers every file in this UTF-8 catalog.
    unsearchable = ()

    def __init__(self, db: sqlite3.Connection):
        super().__init__()
        self.db = db

    def lookup(self, path: PathSpec) -> sqlite3.Row:
        row = self.db.execute(
            "SELECT * FROM entries WHERE path = ?", (path.vfs_path,)
        ).fetchone()
        if row is None:
            raise FileNotFoundError(path.virtual)
        return row

    async def stat(self, path: PathSpec) -> FileStat:
        return metadata(self.lookup(path))

    async def read(self, path: PathSpec) -> bytes:
        row = self.db.execute(
            "SELECT body FROM nodes WHERE path = ?", (path.vfs_path,)
        ).fetchone()
        if row is None:
            raise FileNotFoundError(path.virtual)
        body = row["body"]
        if body is None:
            raise IsADirectoryError(path.virtual)
        return body.encode()

    async def readdir(
        self, path: PathSpec, *, options: ReadDirOptions = ReadDirOptions()
    ):
        key = path.vfs_path
        if key or options.remaining_depth < 2:
            children = [
                metadata(row)
                for row in self.db.execute(
                    "SELECT * FROM entries WHERE parent = ?", (key,)
                )
            ]
            if not children and not self.lookup(path)["directory"]:
                raise NotADirectoryError(path.virtual)
            return children

        # Fetch two levels together. Deeper folders still use ordinary readdir.
        rows = self.db.execute(
            "SELECT * FROM entries WHERE parent = '' "
            "OR parent IN (SELECT path FROM nodes WHERE parent = '')"
        ).fetchall()
        entries = [row for row in rows if row["parent"] == ""]
        seeds = {row["path"]: [] for row in entries if row["directory"]}
        for row in rows:
            if row["parent"]:
                seeds[row["parent"]].append(metadata(row))
        return DirListing(
            entries=[metadata(row) for row in entries], seeds=seeds
        )

    async def read_many(
        self, paths, *, first_lines=None, last_lines=None, inline_bytes=None
    ):
        if not paths or first_lines not in (None, 0) or last_lines is not None:
            return
        # Keep a row for each request, including misses. For wc -c return
        # the UTF-8 byte length without copying file bodies into Python.
        rows = self.db.execute(
            """
            SELECT wanted.key, nodes.path,
                   CASE WHEN ? THEN length(CAST(body AS BLOB))
                        ELSE CAST(body AS BLOB) END AS value
            FROM json_each(?) AS wanted
            LEFT JOIN nodes ON nodes.path = wanted.value
            """,
            (first_lines == 0, json.dumps([p.vfs_path for p in paths])),
        )
        for index, key, value in rows:
            path = paths[index]
            if key is None:
                yield MissingPathError(path)
            elif value is None:
                continue  # A directory, left to stat.
            elif first_lines == 0:
                stat = FileStat(
                    name=key.rsplit("/", 1)[-1], type=FileType.FILE, size=value
                )
                yield FileRead(path, b"", stat)
            else:
                if inline_bytes is not None:
                    if len(value) > inline_bytes:
                        continue
                    inline_bytes -= len(value)
                yield FileRead(path, value)

    def search_files(self, scope, query, *, controls):
        if (
            scope.vfs_path
            or query.ignore_case
            or query.whole_word
            or len(query.texts) != 1
        ):
            return None
        term = query.texts[0]
        if not term.isascii() or not term.isalnum():
            return None
        return self.candidates(scope, term)

    async def candidates(self, scope, term):
        # SQLite supplies possible matches. The builtin checks the full expression.
        for (key,) in self.db.execute(
            "SELECT path FROM nodes WHERE instr(body, ?) > 0", (term,)
        ):
            yield FileEntry(PathSpec.from_str_path(scope.child(key), key))


async def show_limits(db, walk, search, cases):
    print(f"walk_limit={walk} search_limit={search}")
    for command, status, output, limit in cases:
        # Start cold so one command cannot warm the next one's listings.
        catalog = Catalog(db)
        catalog.walk_limit = walk
        catalog.search_limit = search
        ws = Workspace({"/db": catalog})
        try:
            result = await ws.shell(command)
            out = await result.stdout_str()
            err = await result.stderr_str()
            print(f"$ {command}\n{out}{err}exit {result.exit_code}")
            if (
                result.exit_code != status
                or out != output
                or (limit not in err if limit else bool(err))
            ):
                raise RuntimeError(f"Unexpected result for {command}")
        finally:
            await ws.close()


async def main():
    with closing(sqlite3.connect(":memory:")) as db:
        db.row_factory = sqlite3.Row
        db.executescript(CATALOG)
        if "--limits" in sys.argv[1:]:
            first = "/db/team/a.txt:invoice A\n"
            both = first + "/db/team/b.txt:invoice B\n"
            await show_limits(
                db,
                0,
                500,
                [
                    ("cat /db/team/a.txt", 0, "invoice A\n", None),
                    ("rg invoice /db/team/a.txt", 0, "invoice A\n", None),
                    ("find /db -maxdepth 1", 1, "/db\n", "walk_limit"),
                    ("rg invoice /db", 2, both, "walk_limit"),
                ],
            )
            await show_limits(
                db,
                1000,
                1,
                [
                    ("rg invoice /db", 2, first, "search_limit"),
                    ("rg -i invoice /db", 0, both, None),
                ],
            )
            return

        ws = Workspace({"/db": Catalog(db)})
        try:
            for command in (
                "find /db -maxdepth 3 -type f",
                "cat /db/team/a.txt /db/team/b.txt",
                "rg invoice /db",
                "rg -i RECEIPT /db",
            ):
                result = await ws.shell(command)
                error = await result.stderr_str()
                if result.exit_code or error:
                    raise RuntimeError(error or command)
                print(f"$ {command}\n{(await result.stdout_str()).rstrip()}")
        finally:
            await ws.close()


if __name__ == "__main__":
    asyncio.run(main())
