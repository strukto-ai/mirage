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

import re
from pathlib import Path

import pytest
from dulwich.repo import Repo

from mirage.commands.cli.builtin.git.commit import (
    DEFAULT_EMAIL,
    NOT_UTF8,
    identity,
)
from mirage.commands.spec.flag_view import FlagView
from mirage.types import HiddenVars, Visibility
from mirage.view.types import SessionView
from mirage.workspace.session import SessionState
from mirage.workspace.session.state import seed_var, session_view
from tests.commands.cli.builtin.git.conftest import odd_names
from tests.commands.cli.builtin.git.conftest import run as run

SUMMARY = re.compile(rb"^\[main [0-9a-f]{7,}\] (.+)$", re.M)


def env_view(env: dict[str, str]) -> SessionView:
    """The session view over a session holding ``env``.

    Args:
        env (dict[str, str]): the variables the session holds.
    """
    session = SessionState(session_id="s")
    for name, value in env.items():
        seed_var(session, name, value)
    return session_view(session)


def head_commit(repo_path: Path):
    """The commit HEAD names, read by a plain on-disk repository.

    Args:
        repo_path (Path): the repository's working tree.
    """
    with Repo(str(repo_path)) as repo:
        return repo[repo.refs[b"HEAD"]]


def test_the_recorded_identity_is_stated_not_guessed():
    # git would read user.name from a config file that a mount cannot
    # reach. Guessing the operator's own name into someone else's
    # history is the thing to avoid here.
    assert DEFAULT_EMAIL.encode() in identity(FlagView({}))


def test_an_author_flag_overrides_it():
    who = identity(FlagView({"author": "Ada <ada@example.com>"}))
    assert who == b"Ada <ada@example.com>"


@pytest.mark.asyncio
async def test_a_commit_lands_on_the_branch(git_rw, repo_path: Path):
    (repo_path / "a.txt").write_text("changed\n", encoding="utf-8")
    await run(git_rw, "add -A")
    code, out, _err = await run(git_rw, "commit -m 'a change'")
    assert code == 0
    assert SUMMARY.search(out).group(1) == b"a change"
    assert head_commit(repo_path).message == b"a change\n"


@pytest.mark.asyncio
async def test_the_diffstat_counts_lines(git_rw, repo_path: Path):
    (repo_path / "a.txt").write_text(
        "one changed\nand another\n", encoding="utf-8"
    )
    await run(git_rw, "add -A")
    _code, out, _err = await run(git_rw, "commit -m more")
    assert b" 1 file changed, 1 insertion(+)\n" in out


@pytest.mark.asyncio
async def test_a_new_file_gets_a_create_mode_line(git_rw, repo_path: Path):
    (repo_path / "fresh.txt").write_text("x\n", encoding="utf-8")
    await run(git_rw, "add -A")
    _code, out, _err = await run(git_rw, "commit -m fresh")
    assert b" create mode 100644 fresh.txt\n" in out


@pytest.mark.asyncio
async def test_a_removal_gets_a_delete_mode_line(git_rw, repo_path: Path):
    (repo_path / "b.txt").unlink()
    await run(git_rw, "add -A")
    _code, out, _err = await run(git_rw, "commit -m gone")
    assert b" delete mode 100644 b.txt\n" in out


@pytest.mark.asyncio
async def test_the_parent_is_the_commit_that_was_there(
    git_rw, repo_path: Path
):
    before = head_commit(repo_path).id
    (repo_path / "a.txt").write_text("next\n", encoding="utf-8")
    await run(git_rw, "add -A")
    await run(git_rw, "commit -m next")
    assert head_commit(repo_path).parents == [before]


@pytest.mark.asyncio
async def test_nothing_staged_prints_the_status_on_stdout(git_rw):
    # git shows the whole status here rather than a one-line refusal,
    # and it goes to stdout because that is where a status would go.
    code, out, err = await run(git_rw, "commit -m nope")
    assert code == 1
    assert err == b""
    assert out == (b"On branch main\nnothing to commit, working tree clean\n")


@pytest.mark.asyncio
async def test_an_untracked_file_alone_is_still_nothing_to_commit(
    git_rw, repo_path: Path
):
    (repo_path / "fresh.txt").write_text("x\n", encoding="utf-8")
    code, out, _err = await run(git_rw, "commit -m nope")
    assert code == 1
    assert out.endswith(
        b"nothing added to commit but untracked files "
        b'present (use "git add" to track)\n'
    )


@pytest.mark.asyncio
async def test_no_message_is_refused_rather_than_invented(
    git_rw, repo_path: Path
):
    (repo_path / "a.txt").write_text("changed\n", encoding="utf-8")
    await run(git_rw, "add -A")
    code, _out, err = await run(git_rw, "commit")
    assert code == 128
    assert b"no commit message supplied" in err


@pytest.mark.asyncio
async def test_a_commit_is_recorded_in_the_reflog(git_rw, repo_path: Path):
    # git branch reads this to say where a detached HEAD came from, so
    # an absent log turns a good checkout into "(no branch)".
    (repo_path / "a.txt").write_text("changed\n", encoding="utf-8")
    await run(git_rw, "add -A")
    await run(git_rw, "commit -m logged")
    log = (repo_path / ".git" / "logs" / "HEAD").read_bytes()
    assert log.rstrip().endswith(b"commit: logged")
    assert (repo_path / ".git" / "logs" / "refs" / "heads" / "main").exists()


@pytest.mark.asyncio
async def test_a_head_naming_a_path_outside_the_ref_tree_is_refused(
    git_rw, repo_path: Path
):
    config = (repo_path / ".git" / "config").read_bytes()
    (repo_path / ".git" / "HEAD").write_text(
        "ref: refs/heads/../../config\n", encoding="utf-8"
    )
    code, _out, err = await run(git_rw, "commit --allow-empty -m escape")
    assert code == 128
    assert err == (
        b"fatal: cannot lock ref 'HEAD': unable to resolve reference "
        b"'refs/heads/../../config': reference broken\n"
    )
    assert (repo_path / ".git" / "config").read_bytes() == config


def test_the_author_flag_still_wins_over_the_environment():
    view = env_view({"GIT_AUTHOR_NAME": "Env", "GIT_AUTHOR_EMAIL": "e@x"})
    fl = FlagView({"author": "Flag <f@x>"})
    assert identity(fl, view) == b"Flag <f@x>"


def test_the_author_comes_from_the_git_author_variables():
    # Pinned against git 2.50: GIT_AUTHOR_NAME and GIT_AUTHOR_EMAIL name
    # the author, ahead of any config and of the stated default.
    view = env_view({"GIT_AUTHOR_NAME": "A", "GIT_AUTHOR_EMAIL": "a@x"})
    assert identity(FlagView({}), view) == b"A <a@x>"


def test_email_is_the_fallback_address():
    # git falls back to $EMAIL when no GIT_*_EMAIL is set.
    view = env_view({"GIT_AUTHOR_NAME": "A", "EMAIL": "e@x"})
    assert identity(FlagView({}), view) == b"A <e@x>"


def test_no_environment_leaves_the_stated_default():
    assert identity(FlagView({}), env_view({})) == b"mirage <mirage@localhost>"


def test_a_hidden_variable_is_not_read_as_an_identity():
    # The dispatcher filters hidden names, so a hidden GIT_AUTHOR_NAME reads
    # as unset rather than leaking into a commit the session can see.
    session = SessionState(
        session_id="s",
        visibility=Visibility(vars=HiddenVars(patterns=("GIT_AUTHOR_*",))),
    )
    seed_var(session, "GIT_AUTHOR_NAME", "Secret")
    seed_var(session, "GIT_AUTHOR_EMAIL", "s@x")
    assert identity(FlagView({}), session_view(session)) == (
        b"mirage <mirage@localhost>"
    )


@pytest.mark.asyncio
async def test_commit_records_the_environment_author(git_rw, repo_path: Path):
    (repo_path / "a.txt").write_text("changed\n", encoding="utf-8")
    assert (await run(git_rw, "add -A"))[0] == 0
    line = (
        "GIT_AUTHOR_NAME=Ada GIT_AUTHOR_EMAIL=ada@x git -C /repo commit -m env"
    )
    assert (await git_rw.shell(line)).exit_code == 0
    with Repo(str(repo_path)) as repo:
        head = repo[repo.refs[b"HEAD"]]
        assert head.author == b"Ada <ada@x>"


@pytest.mark.asyncio
async def test_all_stages_tracked_changes_but_no_new_file(
    git_rw, repo_path: Path
):
    (repo_path / "a.txt").write_text("edited\n", encoding="utf-8")
    (repo_path / "b.txt").unlink()
    (repo_path / "fresh.txt").write_text("x\n", encoding="utf-8")
    code, out, _err = await run(git_rw, "commit -a -m both")
    assert code == 0
    assert out.split(b"\n", 1)[1] == (
        b" 2 files changed, 1 insertion(+), 2 deletions(-)\n"
        b" delete mode 100644 b.txt\n"
    )
    assert (await run(git_rw, "status --porcelain"))[1] == b"?? fresh.txt\n"


@pytest.mark.asyncio
async def test_all_with_nothing_changed_leaves_the_index_alone(git_rw):
    code, _out, _err = await run(git_rw, "commit -a -m nothing")
    assert code == 1
    assert (await run(git_rw, "status --porcelain"))[1] == b""


@pytest.mark.asyncio
async def test_all_with_paths_is_gits_fatal(git_rw):
    assert await run(git_rw, "commit -a -m x a.txt") == (
        128,
        b"",
        b"fatal: paths 'a.txt ...' with -a does not make sense\n",
    )


@pytest.mark.asyncio
async def test_paths_without_all_are_refused_not_ignored(
    git_rw, repo_path: Path
):
    # Committing the whole index while the caller named one path would
    # record changes nobody asked for.
    (repo_path / "a.txt").write_text("edited\n", encoding="utf-8")
    await run(git_rw, "add -A")
    before = head_commit(repo_path).id
    code, _out, err = await run(git_rw, "commit -m x a.txt")
    assert code == 128
    assert err.startswith(b"fatal: cannot commit 'a.txt' alone")
    assert head_commit(repo_path).id == before


@pytest.mark.asyncio
async def test_a_move_is_summarized_as_a_rename(git_rw):
    await run(git_rw, "mv b.txt c.txt")
    _code, out, _err = await run(git_rw, "commit -m moved")
    assert out.split(b"\n", 1)[1] == (
        b" 1 file changed, 0 insertions(+), 0 deletions(-)\n"
        b" rename b.txt => c.txt (100%)\n"
    )


@pytest.mark.asyncio
async def test_all_refuses_an_unreadable_file_in_git_words(
    git_rw, repo_path: Path
):
    (repo_path / "a.txt").write_text("new\n", encoding="utf-8")
    await git_rw.set_session_profile(
        git_rw.default_session_id,
        {
            "commands": {
                "*": {
                    "decision": "deny",
                    "reason": "sealed",
                    "paths": ["/repo/a.txt"],
                }
            }
        },
    )
    assert await run(git_rw, "commit -a -m x") == (
        128,
        b"",
        b'error: open("a.txt"): Permission denied\n'
        b"error: unable to index file 'a.txt'\n"
        b"fatal: updating files failed\n",
    )


@pytest.mark.asyncio
async def test_a_message_that_is_not_utf8_is_stored_as_latin_1_reads_it():
    # Pinned against git 2.50.1, the reflog keeping the bytes as typed.
    async with odd_names() as shell:
        code, out, err = await shell(
            "cd /r/a; git commit --allow-empty -m $'m\\xff' "
            "--author $'N\\xff <n@x>'"
        )
        assert (code, out.split(b"] ")[1]) == (0, "m\u00ff\n".encode())
        assert err == NOT_UTF8.encode()
        assert await shell("git log -1 --format='%s %an'") == (
            0,
            "m\u00ff N\u00ff\n".encode(),
            b"",
        )
        code, out, _ = await shell("git reflog -1")
        assert out.endswith(b"commit: m\xff\n")
