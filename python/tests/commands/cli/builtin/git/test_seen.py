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
import errno
from dataclasses import replace
from pathlib import Path

import pytest
from dulwich import porcelain
from dulwich.index import EXTENDED_FLAG_SKIP_WORKTREE, FLAG_VALID
from dulwich.objects import ObjectID, Tree
from dulwich.repo import Repo

from mirage.commands.cli.builtin.git import GIT
from mirage.commands.cli.builtin.git.cat_file import typed_bytes
from mirage.commands.cli.builtin.git.constants import GITLINK
from mirage.commands.cli.builtin.git.discover import discover
from mirage.commands.cli.builtin.git.index_codec import (
    IndexRow,
    parse_index,
    render_index,
)
from mirage.commands.cli.builtin.git.repo import open_repo
from mirage.commands.cli.builtin.git.seen import (
    located,
    place_of,
    readable,
    shown_entries,
)
from mirage.context.session_context import (
    bind_caller,
    current_caller,
    reset_caller,
)
from mirage.types import MountMode
from mirage.vfs.disk import DiskVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.commands.cli.builtin.git.conftest import (
    REPO,
    branch_with_paths,
    commit_file,
    conflict_index,
    repo_context,
    write_branch,
)

PROFILES = {
    "veiled": {
        "paths": {"hide": ["/repo/secret.txt", "/repo/box/secret.txt"]}
    },
    "boxed": {"paths": {"hide": ["/repo/box/secret.txt"]}},
    "sealed": {
        "commands": {
            "*": {
                "decision": "deny",
                "reason": "sealed",
                "paths": ["/repo/secret.txt"],
            }
        }
    },
    "kept": {
        "commands": {
            "*": {
                "decision": "deny",
                "reason": "kept",
                "paths": ["/repo/box/secret.txt"],
            }
        }
    },
    "asked": {
        "commands": {
            "*": {
                "decision": "ask",
                "reason": "asked",
                "paths": ["/repo/box/secret.txt"],
            }
        }
    },
    "reserved": {
        "commands": {
            "*": {
                "decision": "deny",
                "reason": "reserved",
                "paths": ["/repo/new/secret.txt"],
            }
        }
    },
    "named": {
        "commands": {
            "*": {
                "decision": "deny",
                "reason": "named",
                "paths": ["*secret.txt"],
            }
        }
    },
    "landed": {"paths": {"hide": ["/repo/to/box/secret.txt"]}},
    "half": {"paths": {"hide": ["/repo/a/secret.txt"]}},
    "cellared": {"paths": {"hide": ["/repo/cellar"]}},
    "fresh": {
        "commands": {
            "*": {
                "decision": "deny",
                "reason": "fresh",
                "paths": ["/repo/new.txt"],
            }
        }
    },
    "walled": {
        "commands": {
            "*": {
                "decision": "deny",
                "reason": "walled",
                "paths": ["/repo/boxf/secret.txt"],
            }
        }
    },
}


@pytest.fixture
def history(tmp_path: Path) -> Path:
    """A repository whose secret was committed twice, beside a folder
    holding another secret and a public file; the second version's bytes
    are also committed at a public place.

    Args:
        tmp_path (Path): pytest temporary directory.
    """
    path = tmp_path / "work"
    (path / "box").mkdir(parents=True)
    Repo.init(str(path), default_branch=b"refs/heads/main").close()
    commit_file(path, "ok.txt", "public\n", "first")
    commit_file(path, "secret.txt", "S3CR3T one\n", "second")
    commit_file(path, "box/secret.txt", "S3CR3T boxed\n", "third")
    commit_file(path, "box/pub.txt", "pub\n", "fourth")
    commit_file(path, "secret.txt", "S3CR3T two\n", "fifth")
    commit_file(path, "copy.txt", "S3CR3T one\n", "sixth")
    return path


async def raw_shell(
    history: Path, line: str, session: str | None = None
) -> tuple[int, bytes, bytes]:
    """Run one line in /repo, as a session or unrestricted.

    Args:
        history (Path): the repository's working tree.
        line (str): the git line.
        session (str | None): the profile to run under, None for none.
    """
    with Workspace(
        {"/repo/": DiskVFS(root=str(history))},
        mode=MountMode.WRITE,
        profiles=PROFILES,
    ) as ws:
        ws.register_cli("git", GIT)
        kw = {}
        if session is not None:
            ws.create_session(session, profile=session)
            kw["session_id"] = session
        io = await ws.shell(f"cd /repo && {line}", **kw)
        return io.exit_code, io.stdout or b"", io.stderr or b""


async def shell(
    history: Path, line: str, session: str | None = None
) -> tuple[int, str, str]:
    """``raw_shell``'s answer as text.

    Args:
        history (Path): the repository's working tree.
        line (str): the git line.
        session (str | None): the profile to run under, None for none.
    """
    code, out, err = await raw_shell(history, line, session)
    return code, out.decode(), err.decode()


@pytest.mark.asyncio
async def test_a_hidden_path_is_one_the_history_never_had(history: Path):
    for line in (
        "git show HEAD:{}",
        "git cat-file -p HEAD:{}",
        "git cat-file -s HEAD:{}",
        "git show :{}",
        "git show {}",
        "git show HEAD {}",
        # From its folder, where git points at what lies there.
        "cd box && git show HEAD:{}",
        "cd box && git show HEAD:./{}",
        "cd box && git show HEAD:../{}",
        "cd box && git show :{}",
        "cd box && git show :./{}",
        "cd box && git show :1:./{}",
    ):
        hidden = await shell(history, line.format("secret.txt"), "veiled")
        missing = await shell(history, line.format("nothere.txt"), "veiled")
        assert hidden == tuple(
            part.replace("nothere.txt", "secret.txt")
            if isinstance(part, str)
            else part
            for part in missing
        )
    assert await shell(history, "git log -S S3CR3T --format=%s", "veiled") == (
        0,
        "sixth\n",
        "",
    )
    assert await shell(history, "git grep -l S3CR3T HEAD~1", "veiled") == (
        1,
        "",
        "",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "ls-files --error-unmatch {}",
        "ls-files --error-unmatch '{}*'",
        "add {}",
        "add '{}*'",
        "add -u {}",
        "rm --cached {}",
        "rm --cached '{}*'",
        "checkout -- {}",
        "restore '{}*'",
        "reset -- {}",
        "diff ':!{}'",
        "log --format=%s ':!{}'",
    ],
)
async def test_a_pathspec_finds_a_hidden_path_no_more_than_an_absent_one(
    history: Path, line: str
):
    (history / "secret.txt").write_text("edited\n", encoding="utf-8")
    hidden, missing = [
        await shell(history, f"git {line.format(name)}", "veiled")
        for name in ("secret.txt", "nothere.txt")
    ]
    assert hidden == tuple(
        part.replace("nothere.txt", "secret.txt")
        if isinstance(part, str)
        else part
        for part in missing
    )


@pytest.mark.asyncio
async def test_an_id_held_only_at_a_hidden_place_names_nothing(
    history: Path,
):
    _, second, _ = await shell(history, "git rev-parse HEAD:secret.txt")
    blob = second.strip()
    assert await shell(history, f"git cat-file -p {blob}", "veiled") == (
        128,
        "",
        f"fatal: Not a valid object name {blob}\n",
    )
    assert (await shell(history, f"git cat-file -e {blob}", "veiled"))[0] == 1
    # The first version's bytes also stand at a public place.
    _, first, _ = await shell(history, "git rev-parse HEAD:copy.txt")
    assert await shell(
        history, f"git cat-file -p {first.strip()}", "veiled"
    ) == (0, "S3CR3T one\n", "")


@pytest.mark.asyncio
async def test_a_tree_lists_what_its_place_holds(history: Path):
    _, root, _ = await shell(history, "git ls-tree --name-only HEAD", "boxed")
    assert "secret.txt" in root.split()
    for line in (
        "git ls-tree --name-only HEAD:box",
        "git cat-file -p HEAD:box",
    ):
        code, out, _ = await shell(history, line, "boxed")
        assert code == 0 and "pub.txt" in out and "secret.txt" not in out
    _, box, _ = await shell(history, "git rev-parse HEAD:box")
    code, out, _ = await shell(
        history, f"git ls-tree --name-only {box.strip()}", "boxed"
    )
    assert (code, out) == (0, "pub.txt\n")
    assert await shell(history, "git show HEAD:box", "boxed") == (
        0,
        "tree HEAD:box\n\npub.txt\n",
        "",
    )
    code, out, _ = await shell(
        history, "git cat-file -p HEAD^{tree}", "veiled"
    )
    assert code == 0 and "secret.txt" not in out and "copy.txt" in out


@pytest.mark.asyncio
async def test_a_rule_keeps_history_content_but_not_names(history: Path):
    refused = (1, "", "git {}: /repo/secret.txt: Permission denied\n")
    for verb, line in (
        ("show", "git show HEAD:secret.txt"),
        ("log", "git log -p"),
        ("grep", "git grep S3CR3T HEAD"),
        ("cat-file", "git cat-file -s HEAD:secret.txt"),
    ):
        code, out, err = await shell(history, line, "sealed")
        assert (code, out, err) == (
            refused[0],
            refused[1],
            refused[2].format(verb),
        )
    code, out, _ = await shell(history, "git log -p -- ok.txt", "sealed")
    assert code == 0 and "public" in out
    code, out, _ = await shell(
        history, "git ls-tree --name-only HEAD", "sealed"
    )
    assert code == 0 and "secret.txt" in out.split()


@pytest.mark.asyncio
async def test_a_place_goes_by_the_stored_object_not_its_tree_entry(
    history: Path,
):
    with Repo(str(history)) as repo:
        head = repo[repo.refs[b"HEAD"]]
        _, blob = repo[head.tree].lookup_path(
            repo.object_store.__getitem__, b"secret.txt"
        )
        tree = Tree()
        tree.add(b"box", 0o40000, blob)
        tree.add(b"secret.txt", GITLINK, blob)
        repo.object_store.add_object(tree)
        write_branch(repo, "lying", tree.id, b"lying")
    assert await shell(
        history, "git cat-file -p lying:secret.txt", "sealed"
    ) == (1, "", "git cat-file: /repo/secret.txt: Permission denied\n")
    assert await shell(history, "git cat-file -t lying:box") == (
        0,
        "blob\n",
        "",
    )
    assert await shell(history, "git cat-file -t lying:box/x") == (
        128,
        "",
        "fatal: path 'box/x' does not exist in 'lying'\n",
    )


@pytest.mark.asyncio
async def test_a_refused_checkout_leaves_the_index_as_it_was(history: Path):
    before = await shell(history, "git ls-files -s secret.txt")
    code, _, err = await shell(
        history, "git checkout HEAD~2 -- secret.txt", "sealed"
    )
    assert (code, err) == (
        1,
        "git checkout: /repo/secret.txt: Permission denied\n",
    )
    assert await shell(history, "git ls-files -s secret.txt") == before
    assert (history / "secret.txt").read_text() == "S3CR3T two\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("public_edit", [False, True])
async def test_a_switch_neither_names_nor_writes_a_hidden_file(
    history: Path, public_edit: bool
):
    # A hidden file is no part of the move: an edit to it neither blocks
    # the switch nor is named when another edit does, and it survives.
    (history / "secret.txt").write_text("S3CR3T edited\n")
    if public_edit:
        (history / "copy.txt").write_text("edited\n")
    _, out, err = await shell(
        history,
        "git checkout -q HEAD~2; echo $?; git log -1 --format=%s",
        "veiled",
    )
    if public_edit:
        assert (out, err) == (
            "1\nsixth\n",
            "error: Your local changes to the following files would be "
            "overwritten by checkout:\n\tcopy.txt\nPlease commit your "
            "changes or stash them before you switch branches.\nAborting\n",
        )
    else:
        assert (out, err) == ("0\nfourth\n", "")
    assert (history / "secret.txt").read_text() == "S3CR3T edited\n"


@pytest.mark.asyncio
async def test_a_switch_that_would_remove_a_hidden_file_is_refused(
    history: Path,
):
    # A branch recording a file at `box` cannot be written without
    # removing the directory and the hidden box/secret.txt in it, so the
    # switch is refused, naming the path the session sees.
    await shell(
        history,
        "git checkout -q -b flat && git rm -rq box && echo f > box"
        " && git add box && git commit -qm flat && git checkout -q main",
    )
    _, out, err = await shell(
        history,
        "git checkout -q flat; echo $?; git branch --show-current",
        "boxed",
    )
    assert (out, err) == (
        "1\nmain\n",
        "error: Your local changes to the following files would be "
        "overwritten by checkout:\n\tbox\nPlease commit your changes or "
        "stash them before you switch branches.\nAborting\n",
    )
    assert (history / "box" / "secret.txt").read_text() == "S3CR3T boxed\n"


@pytest.mark.asyncio
async def test_a_path_in_a_tree_named_by_id_stands_where_the_tree_does(
    history: Path,
):
    _, box, _ = await shell(history, "git rev-parse HEAD:box")
    tree = box.strip()
    code, out, _ = await shell(
        history, f"git cat-file -p {tree}:secret.txt", "boxed"
    )
    assert code == 128 and "S3CR3T" not in out
    assert await shell(
        history, f"git cat-file -p {tree}:pub.txt", "boxed"
    ) == (
        0,
        "pub\n",
        "",
    )


@pytest.mark.asyncio
async def test_a_tag_or_a_ref_naming_a_hidden_blob_names_nothing(
    history: Path,
):
    _, second, _ = await shell(history, "git rev-parse HEAD:secret.txt")
    blob = second.strip()
    porcelain.tag_create(
        str(history),
        b"atag",
        author=b"T <t@example.com>",
        message=b"points at a blob",
        annotated=True,
        objectish=blob.encode(),
    )
    (history / ".git" / "refs" / "tags" / "raw").write_text(blob + "\n")
    for line in (
        "git cat-file blob atag",
        "git show atag",
        "git show -s --tags",
        "git show -s --all",
        "git for-each-ref --format='%(raw)' refs/tags/raw",
        "git for-each-ref --format='%(*raw)' refs/tags/atag",
    ):
        _, out, _ = await shell(history, line, "veiled")
        assert "S3CR3T" not in out, line
    assert await shell(
        history, "git for-each-ref --format='%(raw)' refs/tags/raw", "veiled"
    ) == (0, "", "error: refs/tags/raw does not point to a valid object!\n")
    _, out, _ = await shell(history, "git cat-file blob atag")
    assert out == "S3CR3T two\n"


@pytest.mark.asyncio
async def test_a_tag_naming_a_hidden_tree_shows_the_tag_alone(history: Path):
    branch_with_paths(
        history, "odd", {"cellar/inner//x.txt": b"x\n", "ok.txt": b"o\n"}
    )
    with Repo(str(history)) as repo:
        root = repo[repo[repo.refs[b"refs/heads/odd"]].tree]
        inner = repo[root[b"cellar"][1]][b"inner"][1]
    porcelain.tag_create(
        str(history),
        b"ttag",
        author=b"T <t@example.com>",
        message=b"points at a tree",
        annotated=True,
        objectish=inner,
    )
    code, out, err = await shell(history, "git show ttag", "cellared")
    assert (code, err) == (0, "")
    assert out.startswith("tag ttag\n")
    assert await shell(history, "git show ttag") == (
        128,
        "",
        "fatal: empty filename in tree entry\n",
    )


@pytest.fixture
def twins(tmp_path: Path) -> Path:
    """Two directories holding the same files, so one tree id stands at
    two places.

    Args:
        tmp_path (Path): pytest temporary directory.
    """
    path = tmp_path / "twins"
    (path / "a").mkdir(parents=True)
    (path / "b").mkdir()
    Repo.init(str(path), default_branch=b"refs/heads/main").close()
    for side in ("a", "b"):
        commit_file(path, f"{side}/secret.txt", "S3CR3T twin\n", side)
        commit_file(path, f"{side}/pub.txt", "pub\n", side)
    return path


@pytest.mark.asyncio
async def test_an_operand_shows_its_tree_at_its_own_place(twins: Path):
    code, out, _ = await shell(
        twins, "git grep -l S3CR3T HEAD:a HEAD:b", "half"
    )
    assert (code, out) == (0, "HEAD:b:secret.txt\n")
    assert await shell(twins, "git show HEAD:a HEAD:b", "half") == (
        0,
        "tree HEAD:a\n\npub.txt\n\ntree HEAD:b\n\npub.txt\nsecret.txt\n",
        "",
    )


@pytest.mark.asyncio
async def test_staged_content_answers_to_the_rules(history: Path):
    (history / "new.txt").write_text("S3CR3T new\n")
    assert (await shell(history, "git add new.txt"))[0] == 0
    assert await shell(history, "git diff --cached", "fresh") == (
        1,
        "",
        "git diff: /repo/new.txt: Permission denied\n",
    )


@pytest.mark.asyncio
async def test_a_conflict_stage_answers_to_the_rules(history: Path):
    conflict_index(history, "secret.txt")
    (history / "secret.txt").unlink()
    assert await shell(history, "git diff-files -p", "sealed") == (
        1,
        "",
        "git diff-files: /repo/secret.txt: Permission denied\n",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("conflicted", [True, False])
@pytest.mark.parametrize(
    "line",
    [
        "git diff-files -p -- ok.txt",
        "git diff -- ok.txt",
        "git diff-index -p HEAD -- ok.txt",
    ],
)
async def test_a_work_file_sharing_a_sealed_blob_still_shows(
    history: Path, conflicted: bool, line: str
):
    if conflicted:
        conflict_index(history, "secret.txt")
    (history / "ok.txt").write_text("S3CR3T two\n")
    code, out, err = await shell(history, line, "sealed")
    assert (code, err) == (0, "")
    assert "+S3CR3T two\n" in out


@pytest.mark.asyncio
async def test_raw_tree_bytes_are_read_whole_whatever_an_entry_is_named(
    history: Path,
):
    branch_with_paths(history, "odd", {"/x.txt": b"x\n", "ok.txt": b"o\n"})
    code, raw, err = await raw_shell(
        history, "git cat-file tree odd^{tree}", "veiled"
    )
    assert (code, err) == (0, b"")
    assert await shell(history, "git cat-file -s odd^{tree}", "veiled") == (
        0,
        f"{len(raw)}\n",
        "",
    )


@pytest.mark.asyncio
async def test_raw_tree_bytes_name_only_what_is_seen(history: Path):
    code, raw, _ = await raw_shell(history, "git cat-file tree HEAD", "veiled")
    assert code == 0 and b"copy.txt" in raw and b"secret.txt" not in raw
    _, size, _ = await shell(history, "git cat-file -s HEAD^{tree}", "veiled")
    assert int(size) == len(raw)
    _, batch, _ = await raw_shell(
        history, "echo 'HEAD^{tree}' | git cat-file --batch", "veiled"
    )
    assert b"copy.txt" in batch and b"secret.txt" not in batch
    _, tree, _ = await shell(history, "git rev-parse 'HEAD^{tree}'")
    (history / ".git" / "refs" / "tags" / "root").write_text(tree)
    _, listed, _ = await raw_shell(
        history, "git for-each-ref --format='%(raw)' refs/tags/root", "veiled"
    )
    assert b"copy.txt" in listed and b"secret.txt" not in listed


class OnePlaceGate:
    """A gate whose rules could reach every place but refuse only one."""

    scoped = True
    granted = ()
    judged: frozenset[str] = frozenset()

    def __init__(self, refused: str) -> None:
        self.refused = refused

    def scopes(self, virtual: str) -> bool:
        return True

    def refusal(self, virtual: str) -> str | None:
        return "sealed" if virtual == self.refused else None

    def check(self, virtual: str) -> None:
        if self.refusal(virtual) is not None:
            raise PermissionError(virtual)


async def guarded_repo(ws: Workspace):
    """The mounted repository, opened the way a git verb opens it.

    Args:
        ws (Workspace): the workspace with the repository at /repo.
    """
    ws.register_cli("git", GIT)
    vfs = repo_context(ws).vfs
    assert vfs is not None
    location = await discover(vfs, REPO)
    return await open_repo(vfs, replace(location, vfs=vfs))


@pytest.mark.asyncio
async def test_a_blob_reads_where_any_place_lets_it(history: Path):
    # The same bytes stand at secret.txt in history and at copy.txt; a
    # rule keeps only copy.txt, so they read at secret.txt.
    with Workspace(
        {"/repo/": DiskVFS(root=str(history))}, mode=MountMode.WRITE
    ) as ws:
        repo = await guarded_repo(ws)
        blob = ObjectID(repo[b"HEAD"].tree)
        _, copy = repo[blob].lookup_path(
            repo.object_store.__getitem__, b"copy.txt"
        )
        token = bind_caller(
            replace(current_caller(), gate=OnePlaceGate("/repo/copy.txt"))
        )
        try:
            found = await asyncio.to_thread(
                located, repo, repo.object_store[copy]
            )
            assert found is not None
            assert repo.places[copy] == "secret.txt"
            shown_entries(
                repo,
                {
                    b"copy.txt": (0o100644, copy),
                    b"other.txt": (0o100644, copy),
                },
            )
            readable(repo, copy)
        finally:
            reset_caller(token)


@pytest.mark.asyncio
async def test_a_refused_checkout_over_a_directory_leaves_the_index(
    tmp_path: Path,
):
    path = tmp_path / "work"
    path.mkdir()
    Repo.init(str(path), default_branch=b"refs/heads/main").close()
    commit_file(path, "boxf", "a file\n", "file")
    porcelain.remove(str(path), paths=[str(path / "boxf")])
    (path / "boxf").mkdir()
    commit_file(path, "boxf/secret.txt", "S3CR3T dir\n", "directory")
    before = await shell(path, "git ls-files -s")
    code, _, err = await shell(path, "git checkout HEAD~1 -- boxf", "walled")
    assert (code, err) == (
        1,
        "git checkout: /repo/boxf/secret.txt: Permission denied\n",
    )
    assert await shell(path, "git ls-files -s") == before
    assert (path / "boxf" / "secret.txt").read_text() == "S3CR3T dir\n"


@pytest.mark.asyncio
async def test_a_commit_read_walks_no_history(history: Path):
    with Workspace(
        {"/repo/": DiskVFS(root=str(history))}, mode=MountMode.WRITE
    ) as ws:
        repo = await guarded_repo(ws)
        token = bind_caller(
            replace(current_caller(), gate=OnePlaceGate("/repo/copy.txt"))
        )
        try:
            raw = await asyncio.to_thread(typed_bytes, repo, "HEAD", "commit")
            assert raw is not None and raw.startswith(b"tree ")
            assert repo.sightings is None
        finally:
            reset_caller(token)


@pytest.mark.asyncio
async def test_the_history_walk_sights_each_place_once(history: Path):
    with Workspace(
        {"/repo/": DiskVFS(root=str(history))}, mode=MountMode.WRITE
    ) as ws:
        repo = await guarded_repo(ws)
        head = repo[b"HEAD"]
        _, ok = repo[head.tree].lookup_path(
            repo.object_store.__getitem__, b"ok.txt"
        )
        token = bind_caller(
            replace(current_caller(), gate=OnePlaceGate("/repo/copy.txt"))
        )
        try:
            # A commit stands at no place, so this walks all of history.
            await asyncio.to_thread(place_of, repo, head.id)
            assert repo.seen[ok] == ["ok.txt"]
        finally:
            reset_caller(token)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "diff --no-index secret.txt ok.txt",
        "diff --no-index ok.txt secret.txt",
        "diff --no-index --name-status box/secret.txt box/pub.txt",
        "diff --relative=secret.txt HEAD~4 HEAD",
        "reflog -- secret.txt",
    ],
)
async def test_a_hidden_name_reads_as_an_absent_one(history: Path, line: str):
    code, out, err = await shell(history, line, "veiled")
    absent = line.replace("secret.txt", "nosuch.t")
    other = await shell(history, absent, "veiled")
    named = out.replace("secret.txt", "nosuch.t")
    assert (code, named, err.replace("secret.txt", "nosuch.t")) == other


def marked(
    rows: list[IndexRow], *plain: bytes, **marks: int
) -> list[IndexRow]:
    """Index rows with a mark on each, as ``git update-index`` leaves them.

    Args:
        rows (list[IndexRow]): the rows as read.
        *plain (bytes): the paths to leave as they are.
        **marks (int): the flags to set.
    """
    return [
        row
        if row.path in plain
        else row._replace(entry=replace(row.entry, **marks))
        for row in rows
    ]


def mark(repo: Path, *plain: bytes, **marks: int) -> None:
    """Mark the entries of a repository's index.

    Args:
        repo (Path): the repository's working tree.
        *plain (bytes): the paths to leave as they are.
        **marks (int): the flags to set.
    """
    index = repo / ".git/index"
    version, rows = parse_index(index.read_bytes())
    index.write_bytes(render_index(version, marked(rows, *plain, **marks)))


@pytest.mark.asyncio
async def test_a_hidden_file_left_out_of_the_work_tree_reads_as_an_absent_one(
    history: Path,
):
    # git's advice about a skip-worktree entry would say the index has it.
    mark(history, extended_flags=EXTENDED_FLAG_SKIP_WORKTREE)
    (history / "secret.txt").unlink()
    assert await shell(history, "git mv secret.txt x", "veiled") == (
        128,
        "",
        "fatal: bad source, source=secret.txt, destination=x\n",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, session",
    [
        ("git mv --sparse ok.txt secret.txt", "veiled"),
        ("git mv --sparse -f ok.txt secret.txt", "sealed"),
        ("git mv --sparse secret.txt x && git show :x", "sealed"),
    ],
)
async def test_an_entry_moved_alone_asks_the_rules_as_a_rename_does(
    history: Path, line: str, session: str
):
    mark(history, extended_flags=EXTENDED_FLAG_SKIP_WORKTREE)
    for name in ("ok.txt", "secret.txt"):
        (history / name).unlink()
    before = (history / ".git/index").read_bytes()
    assert await shell(history, line, session) == (
        1,
        "",
        "git mv: /repo/secret.txt: Permission denied\n",
    )
    assert (history / ".git/index").read_bytes() == before


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, marks",
    [
        ("add box", {}),
        ("add -N box", {}),
        ("add -A", {}),
        ("mv ok.txt box", {}),
        (
            "mv --sparse ok.txt box",
            {"extended_flags": EXTENDED_FLAG_SKIP_WORKTREE},
        ),
        ("restore --staged --source=f box", {}),
        ("checkout f -- box", {}),
        ("reset f -- box", {}),
    ],
)
async def test_a_new_path_takes_no_hidden_entry_with_it(
    history: Path, line: str, marks: dict[str, int]
):
    # A branch where box is a file, and an index where a hidden entry is
    # below it still.
    verb = line.split()[0]
    file = "echo x > box; " if verb == "add" else ""
    gone = "rm ok.txt; " if marks else ""
    setup = (
        "git switch -qc f; git rm -rq box; echo f > box; git add box; "
        "git commit -qm f; git switch -q main; rm -r box; "
    )
    assert (await shell(history, setup + file + gone + "true"))[::2] == (0, "")
    if marks:
        mark(history, **marks)
    index = history / ".git/index"
    before = (
        index.read_bytes(),
        sorted(path.name for path in history.iterdir()),
    )
    assert await shell(history, f"git {line}", "boxed") == (
        1,
        "",
        f"git {verb}: /repo/box: Permission denied\n",
    )
    after = index.read_bytes(), sorted(path.name for path in history.iterdir())
    assert after == before
    # Without the hide the new path takes the place of both.
    assert (await shell(history, f"git {line}"))[0] == 0
    staged = await shell(history, "git ls-files")
    assert [name for name in staged[1].split() if "box" in name] == ["box"]


@pytest.mark.asyncio
async def test_a_line_that_would_move_a_hidden_entry_moves_no_file(
    history: Path,
):
    mark(history, b"ok.txt", extended_flags=EXTENDED_FLAG_SKIP_WORKTREE)
    (history / "secret.txt").unlink()
    line = "mkdir to; git mv --sparse ok.txt secret.txt to"
    assert await shell(history, line, "sealed") == (
        1,
        "",
        "git mv: /repo/secret.txt: Permission denied\n",
    )
    assert (history / "ok.txt").exists() and not list(
        (history / "to").iterdir()
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "git mv -f secret.txt ok.txt",
        "git mv ok.txt secret.txt to",
        "git mv -k ok.txt secret.txt to",
        "git rm -f ok.txt secret.txt",
        "git rm -r -f .",
    ],
)
async def test_a_refused_line_leaves_every_file_where_it_was(
    history: Path, line: str
):
    (history / "to").mkdir()
    before = {path: path.read_bytes() for path in history.rglob("*.txt")}
    verb = " ".join(line.split()[:2])
    assert await shell(history, line, "sealed") == (
        1,
        "",
        f"{verb}: /repo/secret.txt: Permission denied\n",
    )
    assert before == {
        path: path.read_bytes() for path in history.rglob("*.txt")
    }
    assert await shell(history, "git status --short") == (0, "", "")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "session", "refused"),
    [
        ("git mv box new", "kept", "box/secret.txt"),
        ("git mv box new", "asked", "box/secret.txt"),
        ("git mv box new", "reserved", "new/secret.txt"),
        ("git mv -k ok.txt box to", "kept", "box/secret.txt"),
    ],
)
@pytest.mark.parametrize("tracked", [True, False])
async def test_a_folder_does_not_take_a_file_out_from_under_its_rule(
    history: Path, line: str, session: str, refused: str, tracked: bool
):
    (history / "to").mkdir()
    if not tracked:
        made = await shell(history, "git rm -q --cached box/secret.txt")
        assert made == (0, "", "")
    before = {path: path.read_bytes() for path in history.rglob("*.txt")}
    assert await shell(history, line, session) == (
        1,
        "",
        f"git mv: /repo/{refused}: Permission denied\n",
    )
    assert before == {
        path: path.read_bytes() for path in history.rglob("*.txt")
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("option", ["", " -k"])
async def test_a_line_that_would_put_a_file_out_of_sight_moves_none(
    history: Path, option: str
):
    # Untracked, so that only the folder's own move is asked about it.
    (history / "to").mkdir()
    made = await shell(history, "git rm -q --cached box/secret.txt")
    assert made == (0, "", "")
    before = {path: path.read_bytes() for path in history.rglob("*.txt")}
    line = f"git mv{option} ok.txt box to"
    assert await shell(history, line, "landed") == (
        1,
        "",
        "git mv: /repo/box: Permission denied\n",
    )
    assert before == {
        path: path.read_bytes() for path in history.rglob("*.txt")
    }


class UnlistedRAM(RAMVFS):
    """A RAM mount that fails to list one folder."""

    async def readdir(self, path):
        if path.virtual == "/repo/box/new":
            raise OSError(errno.EIO, "Input/output error", path.virtual)
        return await super().readdir(path)


@pytest.mark.asyncio
async def test_a_line_with_a_folder_that_cannot_be_judged_moves_no_file():
    # Untracked, so that nothing else of the line lists it.
    hide = {"paths": {"hide": ["/repo/to/box/new/secret.txt"]}}
    with Workspace({"/repo/": UnlistedRAM()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("git", GIT)
        ws.create_session("s", profile=hide)
        await ws.shell(
            "cd /repo && git init -q && mkdir -p box/new to && "
            "touch ok.txt box/pub.txt && git add . && touch box/new/file"
        )
        got = await ws.shell("git -C /repo mv ok.txt box to", session_id="s")
        assert got.exit_code == 1
        assert b"Input/output error" in (got.stderr or b"")
        left = await ws.shell("ls /repo /repo/to")
    assert left.stdout == b"/repo:\nbox\nok.txt\nto\n\n/repo/to:\n"


@pytest.mark.asyncio
async def test_a_folder_moves_where_the_rule_holds_at_both_ends(
    history: Path,
):
    assert await shell(history, "git mv box new", "named") == (0, "", "")
    assert await shell(history, "cat new/pub.txt") == (0, "pub\n", "")
    assert await shell(history, "cat new/secret.txt", "named") == (
        1,
        "",
        "cat: new/secret.txt: Permission denied\n",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("option", ["", " --no-renames"])
async def test_status_pairs_no_rename_with_a_denied_file(
    history: Path, option: str
):
    await shell(history, "echo new > new.txt; git add -N new.txt; rm ok.txt")
    assert await shell(history, f"git status --short{option}", "fresh") == (
        0,
        " A new.txt\n D ok.txt\n",
        "",
    )


@pytest.mark.asyncio
async def test_add_keeps_its_advice_when_a_file_is_denied(history: Path):
    mark(history, b"secret.txt", extended_flags=EXTENDED_FLAG_SKIP_WORKTREE)
    (history / "secret.txt").write_text("other\n")
    code, _, err = await shell(history, "git add ok.txt secret.txt", "sealed")
    told = [line for line in err.splitlines() if not line.startswith("hint:")]
    assert (code, told[3:]) == (
        128,
        [
            "ok.txt",
            'error: open("secret.txt"): Permission denied',
            "error: unable to index file 'secret.txt'",
            "fatal: updating files failed",
        ],
    )


class StatRAM(RAMVFS):
    """A RAM work tree noting each path it is asked to stat."""

    def __init__(self) -> None:
        super().__init__()
        self.asked: list[str] = []

    async def stat(self, path):
        self.asked.append(path.virtual)
        return await super().stat(path)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, out, asked",
    [
        ("ls-files -d -- ok.txt", b"ok.txt\n", ["/repo/ok.txt"]),
        ("ls-files -o -- '*.txt'", b"", []),
    ],
)
async def test_ls_files_looks_for_the_assume_unchanged_files_it_lists(
    line: str, out: bytes, asked: list[str]
):
    vfs = StatRAM()
    gone = ("/repo/ok.txt", "/repo/copy.txt")
    with Workspace({"/repo/": vfs}, mode=MountMode.WRITE) as ws:
        ws.register_cli("git", GIT)
        await ws.shell(
            "cd /repo && git init -q && touch ok.txt copy.txt && git add ."
        )
        version, rows = parse_index(vfs._store.files["/.git/index"])
        vfs._store.files["/.git/index"] = render_index(
            version, marked(rows, flags=FLAG_VALID)
        )
        for path in gone:
            await ws.shell(f"rm {path}")
        vfs.asked.clear()
        got = await ws.shell(f"git -C /repo {line}")
    assert got.stdout == out
    assert [path for path in vfs.asked if path in gone] == asked


@pytest.mark.asyncio
async def test_a_denied_file_in_a_compared_folder_is_a_fatal(history: Path):
    line = "mkdir none; git diff --no-index none ."
    assert await shell(history, line, "sealed") == (
        128,
        "",
        'error: open("./secret.txt"): Permission denied\n'
        "fatal: cannot hash ./secret.txt\n",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "git log --name-only --format=%s --output=saved && cat saved",
        "git diff --binary HEAD~5 HEAD --output=saved && cat saved",
        "git diff --relative=box HEAD~5 HEAD",
        "mkdir none; git diff --no-index --name-status none box",
        "git branch a HEAD~2; git branch b HEAD~1; git reflog a b --stat",
        "git branch a HEAD~2; git branch b HEAD~1; git reflog a b -p",
    ],
)
async def test_no_option_brings_a_hidden_file_back(history: Path, line: str):
    code, out, err = await shell(history, line, "veiled")
    assert err == ""
    assert "pub" in out and "secret.txt" not in out and "boxed" not in out
