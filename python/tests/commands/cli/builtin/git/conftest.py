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

import contextlib
from collections.abc import AsyncIterator, Awaitable, Callable, Iterable
from pathlib import Path

import pytest
from dulwich import porcelain
from dulwich.index import ConflictedIndexEntry, Index, IndexEntry
from dulwich.object_store import MemoryObjectStore
from dulwich.objects import Blob, Commit, Tree
from dulwich.repo import Repo

from mirage.commands.cli.builtin.git import GIT
from mirage.commands.cli.builtin.git.constants import GITLINK, REGULAR
from mirage.commands.cli.builtin.git.discover import discover
from mirage.commands.cli.builtin.git.repo import open_repo
from mirage.commands.cli.builtin.git.types import RepoLocation
from mirage.commands.config import Context
from mirage.types import MountMode, PathSpec
from mirage.vfs.disk import DiskVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.files import Files
from mirage.workspace.session import SessionState
from mirage.workspace.session.state import session_view

ShellFn = Callable[[str], Awaitable[tuple[int, bytes, bytes]]]
AUTHOR = b"Test Author <test@example.com>"
MOUNT = "/repo/"
REPO = PathSpec.from_str_path("/repo")
GITDIR = PathSpec.from_str_path("/repo/.git")
LOCATION = RepoLocation(GITDIR, GITDIR, REPO, REPO)


def commit_file(
    repo_path: Path, name: str, content: str, message: str
) -> bytes:
    """Write one file and commit it, returning the commit id.

    Args:
        repo_path (Path): the repository's working tree.
        name (str): file name relative to the working tree.
        content (str): file content.
        message (str): commit message.
    """
    (repo_path / name).write_text(content, encoding="utf-8")
    porcelain.add(str(repo_path), paths=[str(repo_path / name)])
    return porcelain.commit(
        str(repo_path),
        message=message.encode(),
        author=AUTHOR,
        committer=AUTHOR,
    )


@pytest.fixture
def repo_path(tmp_path: Path) -> Path:
    """A real on-disk repository with three commits on the default branch.

    Built with dulwich rather than hand-written bytes so the fixture is
    genuine git format: real zlib loose objects, a real HEAD, real refs.

    Args:
        tmp_path (Path): pytest temporary directory.
    """
    path = tmp_path / "work"
    path.mkdir()
    Repo.init(str(path), default_branch=b"refs/heads/main").close()
    commit_file(path, "a.txt", "one\n", "first")
    commit_file(path, "b.txt", "two\n", "second")
    commit_file(path, "a.txt", "one changed\n", "third")
    return path


def pack_everything(repo_path: Path) -> None:
    """Move every loose object into a packfile.

    The Toolathlon repositories arrive packed, so the read path has to
    serve a repository whose objects are not loose at all.

    Args:
        repo_path (Path): the repository's working tree.
    """
    with Repo(str(repo_path)) as repo:
        repo.object_store.pack_loose_objects()
        for fanout in (Path(repo.controldir()) / "objects").iterdir():
            if fanout.is_dir() and len(fanout.name) == 2:
                for obj in fanout.iterdir():
                    obj.unlink()
                fanout.rmdir()


def pack_refs(repo_path: Path) -> None:
    """Move every ref into ``packed-refs``, leaving none loose.

    What a fresh clone looks like: the Toolathlon repository keeps
    ``refs/remotes/origin/main`` there and nowhere else.

    Args:
        repo_path (Path): the repository's working tree.
    """
    with Repo(str(repo_path)) as repo:
        repo.refs.pack_refs(all=True)


def commit_merge(repo_path: Path, other: str, message: str) -> bytes:
    """Commit a merge of another branch, returning the commit id.

    Built with ``merge_heads`` rather than by running git, so the test
    needs no git binary. The tree is whatever is staged, which is what
    makes a merge that resolved a conflict expressible too.

    Args:
        repo_path (Path): the repository's working tree.
        other (str): branch to record as the second parent.
        message (str): commit message.
    """
    with Repo(str(repo_path)) as repo:
        head = repo.refs[f"refs/heads/{other}".encode()]
        return repo.get_worktree().commit(
            message=message.encode(),
            author=AUTHOR,
            committer=AUTHOR,
            merge_heads=[head],
        )


def make_branch(repo_path: Path, name: str) -> None:
    """Create a branch, whose ref name may contain slashes.

    Args:
        repo_path (Path): the repository's working tree.
        name (str): branch name, e.g. ``feat/git-cli``.
    """
    porcelain.branch_create(str(repo_path), name.encode())


def commit_gitlink(repo_path: Path, name: str) -> None:
    """Record a gitlink at a path and commit it.

    Written straight into the index because reaching this state through
    the CLI would need a submodule, and what the callers exercise is
    what a verb does to a 160000 entry. It points at this repository's
    own HEAD so the commit it names resolves here: an ordinary
    submodule's does not, and the two failure modes differ.

    Args:
        repo_path (Path): the repository's working tree.
        name (str): the path to record, repository-relative.
    """
    with Repo(str(repo_path)) as repo:
        head = repo.refs[b"HEAD"]
        index = repo.open_index()
        index[name.encode()] = IndexEntry(
            ctime=0,
            mtime=0,
            dev=0,
            ino=0,
            mode=GITLINK,
            uid=0,
            gid=0,
            size=0,
            sha=head,
        )
        index.write()
    porcelain.commit(
        str(repo_path), message=b"gitlink", author=AUTHOR, committer=AUTHOR
    )


def branch_with_gitlink(repo_path: Path, branch: str, name: str) -> None:
    """Write a branch whose tree records a gitlink, leaving HEAD alone.

    The index is untouched on purpose: a branch switch onto a gitlink
    is only reachable while the current branch does not carry one, and
    committing it here would put it in HEAD's tree as well.

    Args:
        repo_path (Path): the repository's working tree.
        branch (str): the branch to write, created from HEAD.
        name (str): the path to record, repository-relative.
    """
    with Repo(str(repo_path)) as repo:
        head = repo.refs[b"HEAD"]
        tree = repo[repo[head].tree]
        assert isinstance(tree, Tree)
        tree.add(name.encode(), GITLINK, head)
        repo.object_store.add_object(tree)
        write_branch(repo, branch, tree.id, b"gitlink")


TreeNode = dict[bytes, "TreeNode | tuple[int, bytes]"]


def write_branch(repo: Repo, branch: str, tree: bytes, message: bytes) -> None:
    """Commit a tree on top of HEAD as a branch, leaving HEAD alone.

    Args:
        repo (Repo): the open repository.
        branch (str): the branch to write.
        tree (bytes): the tree id to commit.
        message (bytes): the commit message.
    """
    head = repo.refs[b"HEAD"]
    commit = Commit()
    commit.tree = tree
    commit.parents = [head]
    commit.author = commit.committer = AUTHOR
    commit.commit_time = commit.author_time = 0
    commit.commit_timezone = commit.author_timezone = 0
    commit.message = message
    repo.object_store.add_object(commit)
    repo.refs[f"refs/heads/{branch}".encode()] = commit.id


def branch_with_paths(
    repo_path: Path,
    branch: str,
    paths: dict[str, bytes],
    modes: dict[str, int] | None = None,
) -> None:
    """Write a branch whose tree holds exactly the given paths, recorded
    verbatim, leaving HEAD alone.

    Built object by object because porcelain refuses the names the
    callers need: each ``/``-separated part becomes its own tree entry,
    whatever it is called. Nothing of HEAD's tree is carried over, so
    every file HEAD has and the branch lacks is a removal. A gitlink
    names HEAD's commit; any other mode records the content as a blob.

    Args:
        repo_path (Path): the repository's working tree.
        branch (str): the branch to write, its parent HEAD.
        paths (dict[str, bytes]): repository-relative path to content.
        modes (dict[str, int] | None): a path's entry mode, a regular
            file where none is given.
    """
    modes = modes or {}
    root: TreeNode = {}
    for path, data in paths.items():
        *parts, leaf = path.encode().split(b"/")
        node = root
        for part in parts:
            child = node.setdefault(part, {})
            assert isinstance(child, dict)
            node = child
        node[leaf] = (modes.get(path, REGULAR), data)
    with Repo(str(repo_path)) as repo:
        head = repo.refs[b"HEAD"]

        def build(node: TreeNode) -> bytes:
            tree = Tree()
            for name, child in node.items():
                if isinstance(child, dict):
                    tree.add(name, 0o40000, build(child))
                elif child[0] == GITLINK:
                    tree.add(name, GITLINK, head)
                else:
                    blob = Blob.from_string(child[1])
                    repo.object_store.add_object(blob)
                    tree.add(name, child[0], blob.id)
            repo.object_store.add_object(tree)
            return tree.id

        write_branch(repo, branch, build(root), branch.encode())


def conflict_index(repo_path: Path, name: str) -> None:
    """Turn one staged path into an unmerged one, stages 1 to 3.

    Written straight into the index because reaching this state through
    the CLI would need a merge, and what the callers exercise is what a
    verb does to a path that is already conflicted.

    Args:
        repo_path (Path): the repository's working tree.
        name (str): the path to conflict, repository-relative.
    """
    index = Index(str(repo_path / ".git" / "index"))
    entry = index[name.encode()]
    assert isinstance(entry, IndexEntry)
    index[name.encode()] = ConflictedIndexEntry(
        ancestor=entry, this=entry, other=entry
    )
    index.write()


@contextlib.contextmanager
def mounted(repo_path: Path):
    """Mount a repository at /repo in a fresh workspace.

    Needed whenever the repository changes shape on disk mid-test: a
    mount caches its listings, so packing behind its back would leave it
    naming loose objects that no longer exist.

    Args:
        repo_path (Path): the repository's working tree.
    """
    with Workspace({MOUNT: DiskVFS(root=str(repo_path))}) as ws:
        yield ws


@contextlib.contextmanager
def mounted_rw(repo_path: Path):
    """Mount a repository writably at /repo, with ``git`` installed.

    The writable twin of ``mounted``, for a test that has to reshape the
    repository on disk between two runs of a verb that writes.

    Args:
        repo_path (Path): the repository's working tree.
    """
    with Workspace(
        {MOUNT: DiskVFS(root=str(repo_path))}, mode=MountMode.WRITE
    ) as ws:
        ws.register_cli("git", GIT)
        yield ws


@pytest.fixture
def workspace(repo_path: Path):
    """A workspace with the fixture repository mounted at /repo.

    Args:
        repo_path (Path): the repository's working tree.
    """
    with Workspace({MOUNT: DiskVFS(root=str(repo_path))}) as ws:
        yield ws


@pytest.fixture
def git_ws(repo_path: Path):
    """A workspace with the repository mounted and ``git`` installed.

    What every end-to-end verb test needs: the CLI has to be registered
    before the shell can route a `git` line to it.

    Args:
        repo_path (Path): the repository's working tree.
    """
    with Workspace({MOUNT: DiskVFS(root=str(repo_path))}) as ws:
        ws.register_cli("git", GIT)
        yield ws


@pytest.fixture
def git_rw(repo_path: Path):
    """A writable workspace with the repository mounted and git installed.

    Separate from ``git_ws`` because the read-only mount is the right
    default for every verb that only reads, and a mutation test that
    silently ran against one would pass for the wrong reason.

    Args:
        repo_path (Path): the repository's working tree.
    """
    with Workspace(
        {MOUNT: DiskVFS(root=str(repo_path))}, mode=MountMode.WRITE
    ) as ws:
        ws.register_cli("git", GIT)
        yield ws


@pytest.fixture
def git_parent(repo_path: Path):
    """A writable workspace mounting the repository's parent at /w, so
    the repository sits at /w/work with a directory above it.

    Args:
        repo_path (Path): the repository's working tree.
    """
    with Workspace(
        {"/w/": DiskVFS(root=str(repo_path.parent))}, mode=MountMode.WRITE
    ) as ws:
        ws.register_cli("git", GIT)
        yield ws


async def open_mounted(ws):
    """Discover and open the repository mounted at /repo.

    Args:
        ws (Workspace): the workspace under test.
    """
    vfs = repo_context(ws).vfs
    assert vfs is not None
    location = await discover(vfs, REPO)
    return await open_repo(vfs, location)


def repo_context(ws) -> Context:
    """The context the dispatcher offers a git leaf inside a workspace.

    Built the way ``handle_command`` builds it, so a test exercising
    a leaf directly sees the same planes a typed line would.

    Args:
        ws (Workspace): the workspace under test.
    """
    return Context(
        vfs=Files(ws.dispatch, ws._namespace.readers(lambda _session: None)),
        session=session_view(SessionState(session_id="test")),
    )


@pytest.fixture
def unborn_path(tmp_path: Path) -> Path:
    """A repository before its first commit.

    HEAD is symbolic and the branch it names has no ref, which is the
    state git calls unborn. Several verbs answer differently here than
    they do anywhere else, so it is a fixture rather than a setup step.

    Args:
        tmp_path (Path): pytest temporary directory.
    """
    path = tmp_path / "fresh"
    path.mkdir()
    Repo.init(str(path), default_branch=b"refs/heads/main").close()
    return path


@pytest.fixture
def unborn_rw(unborn_path: Path):
    """A writable workspace on a repository before its first commit.

    Args:
        unborn_path (Path): the repository's working tree.
    """
    with Workspace(
        {MOUNT: DiskVFS(root=str(unborn_path))}, mode=MountMode.WRITE
    ) as ws:
        ws.register_cli("git", GIT)
        yield ws


async def run(ws: Workspace, line: str) -> tuple[int, bytes, bytes]:
    """Run one git line against the mounted repository.

    Args:
        ws (Workspace): workspace with the repository and CLI.
        line (str): command line without the leading directory.
    """
    result = await ws.shell(f"git -C /repo {line}")
    return result.exit_code, result.stdout or b"", result.stderr or b""


# A merge of two one-file changes with a commit on top, a branch with no
# history in common, a tag naming a blob, and a file named as a branch.
TOPIC = r"""
git init -q -b scratch /repo && cd /repo && mkdir d &&
export GIT_AUTHOR_NAME=A GIT_AUTHOR_EMAIL=a@example.com &&
tree() {
  echo $1 > m && echo $2 > d/h && git add . && git commit -qm x &&
  git rev-parse 'HEAD^{tree}'
} &&
commit() {
  name=$1 at="A <a@example.com> 170000000$2 +0000" tree=$3 && shift 3 &&
  { echo tree $tree; for p in "$@"; do echo parent $p; done
    printf 'author %s\ncommitter %s\n\n%s\n' "$at" "$at" "$name"
  } | git hash-object -w -t commit --stdin
} &&
c1=$(commit c1 1 $(tree 1 1)) &&
c2=$(commit c2 2 $(tree 2 1) $c1) &&
t1=$(commit t1 3 $(tree 1 2) $c1) &&
mg=$(commit mg 4 $(tree 2 2) $c2 $t1) &&
commit c3 5 $(tree 3 2) $mg > .git/refs/heads/main &&
echo $t1 > .git/refs/heads/topic &&
commit alone 6 $(git rev-parse $t1^{tree}) > .git/refs/heads/alone &&
commit again 7 $(git rev-parse $mg^{tree}) $t1 $c2 > .git/refs/heads/again &&
mkdir -p .git/refs/remotes/origin &&
echo $c2 > .git/refs/remotes/origin/main && echo $c1 > .git/refs/tags/v1 &&
git rev-parse $c1:m > .git/refs/tags/blob &&
git symbolic-ref HEAD refs/heads/main && rm .git/refs/heads/scratch &&
echo x > topic && echo x > d/new
"""


# One commit of the same names in several folders, most of them changed
# since, beside untracked files: what pathspecs are told apart by.
FOLDERS = r"""
git init -q -b main /repo && cd /repo && mkdir -p d/e K u/v &&
export GIT_AUTHOR_NAME=A GIT_AUTHOR_EMAIL=a@example.com &&
export GIT_COMMITTER_NAME=A GIT_COMMITTER_EMAIL=a@example.com &&
for p in a.txt b.md d/a.txt d/b.md d/e/a.txt K/A.TXT 'q*.txt' q1.txt; do
  echo one > "$p"
done &&
git add . && git commit -qm one &&
for p in a.txt b.md d/a.txt d/e/a.txt K/A.TXT; do echo two > $p; done &&
echo new > new.txt && echo new > u/n.txt && echo new > u/v/n.md
""".strip()
# The same with everything staged.
ALL_STAGED = f"{FOLDERS} && git add -A"
AMBIGUOUS = (
    "fatal: ambiguous argument '{}': unknown revision or path not in the "
    "working tree.\n"
    "Use '--' to separate paths from revisions, like this:\n"
    "'git <command> [<revision>...] -- [<file>...]'\n"
)


async def written(
    setup: str, line: str
) -> tuple[tuple[int, str, str], str, str]:
    """What a git line that writes answers in a repository of its own, what
    it leaves staged, and which files still differ from the index.

    Args:
        setup (str): the shell line that builds the repository at /repo.
        line (str): the line, less the leading ``git``.
    """
    staged, left = "diff --cached --name-status", "diff --name-only"
    told = await answers(setup, [line, staged, left])
    return told[line], told[staged][1], told[left][1]


async def answers(
    setup: str, lines: Iterable[str], folder: str = "/repo"
) -> dict[str, tuple[int, str, str]]:
    """The exit code, the words printed and the error of git lines run in
    a folder of the repository a shell line builds.

    Args:
        setup (str): the shell line, which builds it at /repo.
        lines (Iterable[str]): the lines, less the leading ``git``.
        folder (str): where the lines run.
    """
    told = {}
    with Workspace({"/repo/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("git", GIT)
        made = await ws.shell(setup)
        assert (made.exit_code, made.stderr) == (0, None)
        for line in lines:
            done = await ws.shell(f"cd {folder} && git {line}")
            words = (await done.stdout_str()).split()
            told[line] = (
                done.exit_code,
                " ".join(words),
                await done.stderr_str(),
            )
    return told


def printed(asked: dict[str, str]) -> dict[str, tuple[int, str, str]]:
    """What ``answers`` gives for lines that print these words.

    Args:
        asked (dict[str, str]): the words by line.
    """
    return {line: (0, words, "") for line, words in asked.items()}


def blobs(*contents: bytes) -> tuple[MemoryObjectStore, list[bytes]]:
    """A store holding each blob, and their ids in the same order.

    Args:
        contents (bytes): blob contents to store.
    """
    store = MemoryObjectStore()
    ids = []
    for content in contents:
        blob = Blob.from_string(content)
        store.add_object(blob)
        ids.append(blob.id)
    return store, ids


def head_ref(repo_path: Path) -> bytes:
    """What ``.git/HEAD`` holds, read straight off disk.

    Args:
        repo_path (Path): the repository's working tree.
    """
    return (repo_path / ".git" / "HEAD").read_bytes().strip()


class TextNames(RAMVFS):
    """A store whose names are text, as an object store's are."""

    byte_names = False


@contextlib.asynccontextmanager
async def odd_names() -> AsyncIterator[ShellFn]:
    """A shell with git, ``/t`` a store whose names are text and ``/r/a`` a
    repository whose ``main`` holds a file and a folder named in a byte
    that is not UTF-8: ``plain`` has neither, ``file`` the file alone.
    """
    with Workspace(
        {"/r": RAMVFS(), "/t": TextNames()}, mode=MountMode.EXEC
    ) as ws:
        ws.register_cli("git", GIT)

        async def shell(line: str) -> tuple[int, bytes, bytes]:
            io = await ws.shell(line)
            return (
                io.exit_code,
                await io.materialize_stdout(),
                await io.materialize_stderr(),
            )

        made = await shell(
            "mkdir /r/a; cd /r/a; git init -q -b main; echo a > a.txt; "
            "git add .; git commit -qm one; git branch plain; mkdir d; "
            "echo x > $'d/\\xff'; echo z > z.txt; git add .; "
            "git commit -qm two; git branch file; mkdir $'e\\xff'; "
            "echo q > $'e\\xff/q'; git add .; git commit -qm three; cd /"
        )
        assert made == (0, b"", b"")
        yield shell
