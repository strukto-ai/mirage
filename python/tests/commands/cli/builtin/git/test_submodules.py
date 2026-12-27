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

import pytest

from mirage.commands.cli.builtin.git import GIT
from mirage.commands.cli.builtin.git.errors import GitError
from mirage.commands.cli.builtin.git.submodules import submodule_names
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace

PROFILES = {
    "veiled": {"paths": {"hide": ["/repo/.gitmodules"]}},
    "sealed": {
        "commands": {
            "*": {
                "decision": "deny",
                "reason": "sealed",
                "paths": ["/repo/.gitmodules"],
            }
        }
    },
    "blind": {"paths": {"hide": ["/repo/in/deep"]}},
    "screened": {"paths": {"hide": ["/repo/in/new", "/repo/e/new"]}},
    **{
        name: {
            "commands": {
                "*": {"decision": "deny", "reason": name, "paths": [path]}
            }
        }
        for name, path in (
            ("other", "/repo/a.txt"),
            ("file", "/repo/in/s"),
            ("history", "/repo/in/.git/HEAD"),
            ("modules", "/repo/.git/modules/lib/HEAD"),
            ("config", "/repo/.git/modules/lib/config"),
            ("pointer", "/repo/z/.git"),
            ("second", "/repo/.git/modules/two/HEAD"),
            ("inner", "/repo/.git/modules/lib/modules/deep/HEAD"),
            ("inner_config", "/repo/.git/modules/lib/modules/deep/config"),
            ("inner_pointer", "/repo/z/deep/.git"),
            ("innermost", "/repo/.git/modules/lib/modules/deep/modules/er"),
            ("child_pointer", "/repo/new/in/deep/.git"),
            ("far", "/repo/far/lib/config"),
        )
    },
}
# A repository in another, which .gitmodules calls lib.
NESTED = (
    "git init -q -b main . && echo 1 > a.txt && git init -q -b main in && "
    "echo s > in/s && git -C in add s && git -C in commit -qm s && "
)
NAMED = (
    NESTED + "printf '[submodule \"lib\"]\\n\\tpath = in\\n' > .gitmodules && "
    "git add . 2> /dev/null && git commit -qm one"
)
# The same with a repository in that one, which its own .gitmodules names.
DEEP = NAMED.replace(
    "git -C in add s && ",
    "git init -q -b main in/deep && echo d > in/deep/d && "
    "git -C in/deep add d && git -C in/deep commit -qm d && "
    "printf '[submodule \"deep\"]\\n\\tpath = deep\\n' > in/.gitmodules && "
    "git -C in add . 2> /dev/null && ",
)
# The history of that one is with the history around it, by another name.
RENAMED = (
    "mkdir in/.git/modules && mv in/deep/.git in/.git/modules/old && "
    "echo 'gitdir: ../.git/modules/old' > in/deep/.git && "
    "git config -f in/.git/modules/old/config core.worktree ../../../deep"
)
# Another beside it.
TWO = (
    "git init -q -b main two && echo t > two/t && git -C two add t && "
    "git -C two commit -qm t && git add two 2> /dev/null && "
    "printf '[submodule \"two\"]\\n\\tpath = two\\n' >> .gitmodules && "
    "git commit -qam two"
)
MIGRATED = (
    "Migrating git directory of 'in' from\n'/repo/in/.git' to\n"
    "'/repo/.git/modules/lib'\n"
)
CHANGED = (
    "error: the following file has local modifications:\n    in\n"
    "(use --cached to keep the file, or -f to force removal)\n"
)


class Shell:
    """A workspace whose lines run in /repo, answering as text.

    Args:
        *mounts (str): other mounts beside the one at /repo.
    """

    def __init__(self, *mounts: str) -> None:
        self.ws = Workspace(
            {at: RAMVFS() for at in ("/repo/", *mounts)},
            mode=MountMode.WRITE,
            profiles=PROFILES,
        )
        self.ws.register_cli("git", GIT)
        for name in PROFILES:
            self.ws.create_session(name, profile=name)

    async def __call__(
        self, line: str, session: str | None = None
    ) -> tuple[int, str, str]:
        kw = {} if session is None else {"session_id": session}
        io = await self.ws.shell(f"cd /repo && {line}", **kw)
        out, err = io.stdout or b"", io.stderr or b""
        return io.exit_code, out.decode(), err.decode()

    async def made(self, *lines: str) -> None:
        """Run the lines that set a test up, none of which may fail."""
        for line in lines:
            answer = await self(line)
            assert answer[0] == 0, (line, answer)

    async def state(self) -> tuple[int, str, str]:
        """What the index and the work tree hold, .git/modules included."""
        return await self(
            "git ls-files -s; cat .gitmodules; find . -path ./.git -prune -o "
            "-print | sort; find .git/modules -name HEAD 2> /dev/null"
        )


@pytest.mark.parametrize(
    ("text", "names", "warned"),
    [
        ('[submodule "a"]\n\tpath = x\n\tpath = in\n', {"in": "a"}, ""),
        (
            '[submodule "a"]\n\tpath = in\n[submodule "b"]\n\tpath = in\n'
            '[submodule "a"]\n\turl = u\n',
            {"in": "b"},
            "",
        ),
        (
            '[Submodule "a"] path = "p q" ; why\r\n[submodule.B]\n\tpath=x\\\n'
            "y\n[submodule]\n\tpath = z\n[other]\n\tpath = z\n",
            {"p q": "a", "xy": "b"},
            "",
        ),
        (
            '[submodule "../a"]\n\tpath = in\n\turl = u\n[submodule "a\\\\.."]'
            '\n\tpath = in\n[submodule ""]\n\tpath = in\n',
            {},
            "warning: ignoring suspicious submodule name: ../a\n"
            * 2
            + "warning: ignoring suspicious submodule name: a\\..\n"
            "warning: ignoring suspicious submodule name: \n",
        ),
        (
            '[submodule "a"]\n\tpath = -in\n',
            {},
            "warning: ignoring 'submodule.a.path' which may be interpreted "
            "as a command-line option: -in\n",
        ),
    ],
)
def test_the_names_gitmodules_gives(text, names, warned):
    said: list[str] = []
    assert submodule_names(text.encode(), "file x", said) == names
    assert "".join(said) == warned


@pytest.mark.parametrize(
    ("text", "line", "warned"),
    [
        (
            '[submodule "a"]\n\tpath\n',
            2,
            "error: missing value for 'submodule.a.path'\n",
        ),
        ('[submodule "a"]\n\tpath = in\n\twrong ]\n', 3, ""),
        ('[submodule "a"\n\tpath = in\n', 1, ""),
    ],
)
def test_a_gitmodules_git_cannot_read(text, line, warned):
    said: list[str] = []
    with pytest.raises(GitError) as caught:
        submodule_names(text.encode(), "file x", said)
    assert str(caught.value) == f"bad config line {line} in file x"
    assert "".join(said) == warned


@pytest.mark.asyncio
async def test_a_hidden_gitmodules_reads_as_an_absent_one():
    sh = Shell()
    await sh.made(NAMED)
    assert await sh("git rm in", "veiled") == (
        128,
        "",
        "fatal: could not lookup name for submodule 'in'\n",
    )
    assert await sh("git mv in z", "veiled") == (0, "", "")
    assert await sh("git status --short; cat .gitmodules") == (
        0,
        'R  in -> z\n[submodule "lib"]\n\tpath = in\n',
        "",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    ["git rm in", "git rm --cached in", "git mv in z", "git mv -k in z"],
)
async def test_a_denied_gitmodules_refuses_before_anything_changes(line: str):
    sh = Shell()
    await sh.made(NAMED)
    before = await sh.state()
    verb = " ".join(line.split()[:2])
    assert await sh(line, "sealed") == (
        1,
        "",
        f"{verb}: /repo/.gitmodules: Permission denied\n",
    )
    assert await sh.state() == before


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("session", "refused"),
    [
        ("other", "a.txt"),
        ("file", "in/s"),
        ("history", "in/.git/HEAD"),
        ("modules", ".git/modules/lib/HEAD"),
        ("second", ".git/modules/two/HEAD"),
        ("inner", ".git/modules/lib/modules/deep/HEAD"),
    ],
)
async def test_a_rule_refuses_before_a_history_moves(
    session: str, refused: str
):
    shell = Shell()
    await shell.made(DEEP, TWO, "echo k > in/kept")
    before = await shell.state()
    assert await shell("git rm -f a.txt in two", session) == (
        1,
        "",
        f"git rm: /repo/{refused}: Permission denied\n",
    )
    assert await shell.state() == before


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("given", "session", "refused"),
    [
        # A link that only holds until the history around it has moved.
        (RENAMED, "inner_config", ".git/modules/lib/modules/deep/config"),
        (
            RENAMED.replace("old", "deep")
            + " && rm in/.git/modules/deep/config",
            "inner_config",
            ".git/modules/lib/modules/deep/config",
        ),
        # The same where only the objects are there, through a symlink, and
        # one to that history itself.
        (
            RENAMED + " && mkdir far && "
            "cp in/.git/modules/old/HEAD in/.git/modules/old/index far && "
            "echo ../in/.git/modules/old > far/commondir && "
            "echo 'gitdir: ../../far' > in/deep/.git",
            "inner_config",
            ".git/modules/lib/modules/deep/config",
        ),
        (
            RENAMED + " && ln -s .git in/alias && "
            "echo 'gitdir: ../alias/modules/old' > in/deep/.git",
            "inner_config",
            ".git/modules/lib/modules/deep/config",
        ),
        (
            RENAMED + " && echo 'gitdir: ../.git' > in/deep/.git",
            "inner_config",
            ".git/modules/lib/modules/deep/config",
        ),
        # A link that leads nowhere, to a history that holds another.
        (
            "git init -q -b main in/deep/er && echo e > in/deep/er/e && "
            "git -C in/deep/er add e && git -C in/deep/er commit -qm e && "
            "printf '[submodule \"er\"]\\n\\tpath = er\\n' > "
            "in/deep/.gitmodules && git -C in/deep add . 2> /dev/null && "
            + RENAMED.replace("old", "deep")
            + " && echo 'gitdir: ../nowhere' > in/deep/.git",
            "innermost",
            ".git/modules/lib/modules/deep/modules/er/config",
        ),
        # A symlink above the place.
        (
            "mkdir far && ln -s ../far .git/modules",
            "far",
            "far/lib/config",
        ),
    ],
)
async def test_a_rule_on_a_place_linked_by_name_refuses_as_early(
    given: str, session: str, refused: str
):
    shell = Shell()
    await shell.made(DEEP, given)
    before = await shell.state()
    assert await shell("git rm -f in", session) == (
        1,
        "",
        f"git rm: /repo/{refused}: Permission denied\n",
    )
    assert await shell.state() == before


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("made", "then", "session", "refused"),
    [
        (NAMED, "true", "config", ".git/modules/lib/config"),
        (
            NAMED,
            "ln -s .git alias && "
            "echo 'gitdir: ../../alias/modules/lib' > box/in/.git",
            "config",
            ".git/modules/lib/config",
        ),
        (
            DEEP,
            "rm box/in/deep/.git && git config -f .git/modules/lib/config "
            "submodule.deep.active true",
            "child_pointer",
            "new/in/deep/.git",
        ),
    ],
)
async def test_a_folder_stays_where_a_link_in_it_may_not_be_written(
    made: str, then: str, session: str, refused: str
):
    shell = Shell()
    await shell.made(made, "echo k > in/kept && mkdir box")
    # Refused for the new file, once its history is in .git/modules.
    assert (await shell("git rm in"))[0] == 1
    await shell.made("git mv in box && git commit -qm two", then)
    before = await shell.state()
    assert await shell("git mv box new", session) == (
        1,
        "",
        f"git mv: /repo/{refused}: Permission denied\n",
    )
    assert await shell.state() == before


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("session", "refused"),
    [
        ("config", ".git/modules/lib/config"),
        ("pointer", "z/.git"),
        ("inner_config", ".git/modules/lib/modules/deep/config"),
        ("inner_pointer", "z/deep/.git"),
    ],
)
async def test_a_submodule_stays_where_its_links_may_not_be_written(
    session: str, refused: str
):
    shell = Shell()
    await shell.made(DEEP, "echo k > in/kept")
    # Refused for the new file, once its history is in .git/modules.
    assert (await shell("git rm in"))[0] == 1
    before = await shell.state()
    assert await shell("git mv in z", session) == (
        1,
        "",
        f"git mv: /repo/{refused}: Permission denied\n",
    )
    assert await shell.state() == before


@pytest.mark.asyncio
@pytest.mark.parametrize("folder", ["in", "e"])
async def test_a_folder_that_would_show_a_hidden_file_stays(folder: str):
    shell = Shell()
    await shell.made(
        NAMED,
        "mkdir d e && echo e > e/e && git add e && git commit -qm two",
        "echo k > in/new && echo k > e/new",
    )
    before = await shell.state()
    # Refused before a.txt goes, which the line names first.
    assert await shell(f"git mv a.txt {folder} d", "screened") == (
        128,
        "",
        f"fatal: Permission denied, source={folder}, destination=d/{folder}\n",
    )
    assert await shell.state() == before
    line = f"git mv -k a.txt {folder} d && ls d"
    assert await shell(line, "screened") == (0, "a.txt\n", "")


@pytest.mark.asyncio
async def test_a_submodule_in_a_submodule_keeps_its_history():
    sh = Shell()
    await sh.made(DEEP)
    code, out, err = await sh("git rm in")
    assert (code, out) == (0, "rm 'in'\n")
    assert err == MIGRATED + (
        "Migrating git directory of 'in/deep' from\n'/repo/in/deep/.git' to\n"
        "'/repo/.git/modules/lib/modules/deep'\n"
    )
    assert await sh(
        "ls -A; git --git-dir .git/modules/lib/modules/deep --work-tree . "
        "log --format=%s"
    ) == (0, ".git\n.gitmodules\na.txt\nd\n", "")


@pytest.mark.asyncio
async def test_a_history_behind_a_symlink_is_moved_itself():
    # As git 2.50.1 does, which writes the new .git file through the link.
    sh = Shell()
    await sh.made(NAMED, "mv in/.git store && ln -s ../store in/.git")
    assert await sh("git rm in; git status --short; cat store") == (
        0,
        "rm 'in'\nM  .gitmodules\nD  in\n?? store\n"
        "gitdir: ../.git/modules/lib\n",
        MIGRATED.replace("in/.git", "store"),
    )
    assert await sh(
        "git --git-dir .git/modules/lib --work-tree . log --format=%s"
    ) == (0, "s\n", "")


@pytest.mark.asyncio
@pytest.mark.parametrize("session", [None, "blind"])
async def test_a_hidden_submodule_in_a_submodule_is_not_named(session):
    sh = Shell()
    await sh.made(DEEP.replace('[submodule "deep"]', "[other]"))
    refused = (
        128,
        "",
        MIGRATED + "fatal: could not lookup name for submodule 'deep'\n"
        "fatal: could not recurse into submodule 'in'\n",
    )
    gone = (0, "rm 'in'\n", MIGRATED)
    answer = await sh("git rm in", session)
    assert answer == (refused if session is None else gone)


@pytest.mark.asyncio
async def test_a_moved_submodule_is_still_a_repository_all_the_way_down():
    sh = Shell()
    await sh.made(DEEP)
    # The refusal comes after both .git folders have moved.
    assert (await sh("echo x > in/new; git rm in"))[0] == 1
    line = "rm in/new; mkdir -p p/q; git mv in p/q/z && cat p/q/z/deep/.git"
    assert await sh(line) == (
        0,
        "gitdir: ../../../../.git/modules/lib/modules/deep\n",
        "",
    )
    for at in ("p/q/z", "p/q/z/deep"):
        assert await sh(f"git -C {at} status --short") == (0, "", "")
    assert await sh("git status --short; tail -1 .gitmodules") == (
        0,
        "M  .gitmodules\nR  in -> p/q/z\n\tpath = p/q/z\n",
        "",
    )


@pytest.mark.asyncio
async def test_new_commits_are_not_lost_with_the_folder():
    # git 2.50.1 does not see them when the same line has moved `.git`.
    sh = Shell()
    await sh.made(NAMED)
    line = "echo t > in/t; git -C in add t; git -C in commit -qm t; git rm in"
    assert await sh(line) == (1, "", MIGRATED + CHANGED)
    assert await sh("ls in; git ls-files in") == (0, "s\nt\nin\n", "")


@pytest.mark.asyncio
async def test_a_submodule_that_cannot_be_compared_is_kept():
    # Its config names another folder's files as the ones to compare.
    sh = Shell()
    await sh.made(NAMED, "echo x > in/new && ! git rm in 2> /dev/null")
    line = "git config -f .git/modules/lib/config core.worktree ../../..; "
    assert await sh(line + "rm in/new; git rm in") == (1, "", CHANGED)
    assert await sh("ls in") == (0, "s\n", "")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "refusal"),
    [
        (
            "git rm in",
            "cannot remove '/repo/in': '/repo/in/box' is a mount root",
        ),
        (
            "git rm -f a.txt in",
            "cannot remove '/repo/in': '/repo/in/box' is a mount root",
        ),
        (
            "git mv in z",
            "renaming 'in' to 'z' failed: Device or resource busy",
        ),
    ],
)
async def test_a_mount_in_a_submodule_stays(line: str, refusal: str):
    sh = Shell()
    await sh.made(NAMED)
    sh.ws.add_mount("/repo/in/box/", RAMVFS(), MountMode.WRITE)
    await sh.made("echo kept > in/box/file")
    before = await sh.state()
    assert await sh(line) == (128, "", f"fatal: {refusal}\n")
    assert await sh.state() == before
    assert await sh("git rm --cached in; cat in/box/file") == (
        0,
        "rm 'in'\nkept\n",
        "",
    )


@pytest.mark.asyncio
async def test_a_history_is_not_moved_to_another_mount():
    sh = Shell("/repo/.git/")
    await sh.made(NAMED)
    before = await sh.state()
    code, out, err = await sh("git rm in")
    assert (code, out) == (128, "")
    assert err == MIGRATED + (
        "fatal: could not migrate git directory from '/repo/in/.git' to "
        "'/repo/.git/modules/lib': Invalid cross-device link\n"
    )
    assert await sh.state() == before


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "status"),
    [
        ("git mv -k x/o y/o t", "R  x/o/one -> t/o/one\n?? y/o/new\n"),
        ("git mv -k y/o no/z", "?? y/o/new\n"),
    ],
)
async def test_k_leaves_a_folder_that_cannot_move_as_it_is(line, status):
    # git 2.50.1 deletes such a folder, new files too, and moves its entries.
    sh = Shell()
    await sh.made(
        "git init -q -b main . && mkdir -p x/o y/o t && echo 1 > x/o/one && "
        "echo 2 > y/o/two && echo k > t/k && git add . && git commit -qm one "
        "&& echo 3 > y/o/new"
    )
    assert await sh(line) == (0, "", "")
    assert await sh("git status --short && cat y/o/two y/o/new") == (
        0,
        status + "2\n3\n",
        "",
    )
