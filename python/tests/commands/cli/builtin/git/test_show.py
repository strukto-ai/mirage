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
from dulwich import porcelain
from dulwich.objects import Tree
from dulwich.repo import Repo

from mirage.commands.cli.builtin.git import GIT
from tests.commands.cli.builtin.git.conftest import (
    AUTHOR,
    TOPIC,
    answers,
    commit_file,
    commit_merge,
    make_branch,
    mounted,
    printed,
    write_branch,
)
from tests.commands.cli.builtin.git.conftest import run as run

SEPARATE = (
    "Use '--' to separate paths from revisions, like this:\n"
    "'git <command> [<revision>...] -- [<file>...]'\n"
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "newline,ending,has_body,prefix,continuation,blank",
    [
        ("\n", "", True, "", False, ""),
        ("\n", "", False, "", False, ""),
        ("\n", "\n", True, "", False, ""),
        ("\n", "\n", False, "", False, ""),
        ("\r\n", "", True, "", False, ""),
        ("\r\n", "\r\n", True, "", False, ""),
        ("\n", "", True, "\n\n", False, ""),
        ("\r\n", "", True, "\r\n\r\n", False, ""),
        ("\r\n", "\r\n", True, "", True, ""),
        ("\n", "", True, "", False, " "),
        ("\n", "", True, "", False, "\t"),
        ("\n", "", True, "", False, " \t\r"),
        ("\n", "", True, " \t\n\t \n", False, " \t"),
        ("\r\n", "", True, " \t\r\n\t \r\n", False, " \t"),
        ("\n", "", True, "", True, " \t"),
        ("\n", "\n \t", True, "", False, ""),
    ],
    ids=[
        "body-unterminated",
        "empty-body-unterminated",
        "body-terminated",
        "empty-body-terminated",
        "crlf-unterminated",
        "crlf-terminated",
        "leading-lf",
        "leading-crlf",
        "multiline-crlf",
        "blank-0",
        "blank-1",
        "blank-2",
        "leading-whitespace-lf",
        "leading-whitespace-crlf",
        "multiline-spaces",
        "trailing-blank-line-without-newline",
    ],
)
@pytest.mark.parametrize("count", [1, 2])
@pytest.mark.parametrize(
    "template", ["subject=%s%nbody=%b", "raw=%B", "body=%b|subject=%s"]
)
async def test_message_endings_match_git_2_51_2(
    git_ws,
    repo_path,
    newline,
    ending,
    has_body,
    prefix,
    continuation,
    blank,
    count,
    template,
):
    """Preserve message endings measured with git 2.51.2 commit-tree."""
    expected = []
    for subject in ("one", "two"):
        body = f"body {subject}{ending}" if has_body else ""
        title = subject + (" continued" if continuation else "")
        stored_title = subject + (
            f"{newline}continued" if continuation else ""
        )
        message = (
            prefix
            + stored_title
            + (f"{newline}{blank}{newline}{body}" if has_body else ending)
        )
        commit_file(repo_path, "message.txt", subject, message)
        expected.append(
            {
                "subject=%s%nbody=%b": f"subject={title}\nbody={body}\n",
                "raw=%B": f"raw={message}\n",
                "body=%b|subject=%s": f"body={body}|subject={title}\n",
            }[template]
        )
    stdout = "".join(reversed(expected[-count:])).encode()
    revisions = "HEAD" if count == 1 else "HEAD HEAD~1"
    for command in (f"show -s {revisions}", f"log -{count} HEAD"):
        result = await git_ws.shell(
            f"git -C /repo {command} --format='{template}'"
        )
        assert (result.exit_code, result.stderr) == (0, None)
        assert result.stdout == stdout


@pytest.mark.asyncio
async def test_no_operand_shows_head(git_ws):
    result = await git_ws.shell("git -C /repo show")
    assert result.exit_code == 0
    assert "    third" in result.stdout.decode()


@pytest.mark.asyncio
async def test_the_header_block_comes_before_the_patch(git_ws):
    result = await git_ws.shell("git -C /repo show HEAD")
    lines = result.stdout.decode().split("\n")
    assert lines[0].startswith("commit ")
    assert lines[1] == "Author: Test Author <test@example.com>"
    assert lines[2].startswith("Date:   ")
    assert lines[3] == ""
    assert lines[4] == "    third"


@pytest.mark.asyncio
async def test_the_patch_shows_what_the_commit_changed(git_ws):
    result = await git_ws.shell("git -C /repo show HEAD")
    text = result.stdout.decode()
    assert "diff --git a/a.txt b/a.txt" in text
    assert "-one" in text
    assert "+one changed" in text


@pytest.mark.asyncio
async def test_an_ancestry_suffix_walks_back(git_ws):
    result = await git_ws.shell("git -C /repo show HEAD~2")
    assert "    first" in result.stdout.decode()


@pytest.mark.asyncio
async def test_a_root_commit_diffs_against_nothing(git_ws):
    # No parent, so every file it adds is new. The patch must still
    # render rather than fall over looking for a parent tree.
    result = await git_ws.shell("git -C /repo show HEAD~2")
    text = result.stdout.decode()
    assert result.exit_code == 0
    assert "new file mode" in text
    assert "+one" in text


@pytest.mark.asyncio
async def test_a_commit_id_operand_resolves(git_ws):
    listing = await git_ws.shell("git -C /repo log --oneline -n 1")
    short = listing.stdout.decode().split(" ", 1)[0]
    result = await git_ws.shell(f"git -C /repo show {short}")
    assert result.exit_code == 0
    assert "    third" in result.stdout.decode()


@pytest.mark.asyncio
async def test_an_unknown_revision_is_a_fatal(git_ws):
    result = await git_ws.shell("git -C /repo show nope")
    assert result.exit_code == 128
    assert result.stderr.startswith(b"fatal: ambiguous argument 'nope'")


@pytest.mark.asyncio
async def test_walking_off_the_end_of_history_is_a_fatal(git_ws):
    result = await git_ws.shell("git -C /repo show HEAD~9")
    assert result.exit_code == 128
    assert b"unknown revision" in result.stderr


@pytest.mark.asyncio
async def test_a_merge_names_its_parents(repo_path):
    make_branch(repo_path, "side")
    commit_merge(repo_path, "side", "merge side")
    with mounted(repo_path) as ws:
        ws.register_cli("git", GIT)
        result = await ws.shell("git -C /repo show HEAD")
    lines = result.stdout.decode().split("\n")
    assert lines[0].startswith("commit ")
    assert lines[1].startswith("Merge: ")
    parents = lines[1].removeprefix("Merge: ").split(" ")
    assert len(parents) == 2
    assert all(len(p) == 7 for p in parents)


@pytest.mark.asyncio
async def test_a_merge_shows_no_patch(repo_path):
    # git renders a merge as a combined diff against every parent, which
    # is empty whenever the result matches one of them. Showing a
    # first-parent patch here would print something git never does.
    make_branch(repo_path, "side")
    commit_merge(repo_path, "side", "merge side")
    with mounted(repo_path) as ws:
        ws.register_cli("git", GIT)
        result = await ws.shell("git -C /repo show HEAD")
    assert result.exit_code == 0
    assert b"diff --git" not in result.stdout
    assert result.stdout.rstrip(b"\n").endswith(b"    merge side")


@pytest.mark.asyncio
async def test_stat_replaces_the_patch_with_the_table(git_ws):
    result = await git_ws.shell("git -C /repo show --stat HEAD")
    text = result.stdout.decode()
    assert " a.txt | 2 +-" in text
    assert " 1 file changed, 1 insertion(+), 1 deletion(-)" in text
    assert "diff --git" not in text


@pytest.mark.asyncio
async def test_name_only_lists_bare_paths(git_ws):
    result = await git_ws.shell("git -C /repo show --name-only HEAD")
    text = result.stdout.decode()
    assert text.endswith("\n\na.txt\n")
    assert "diff --git" not in text


@pytest.mark.asyncio
async def test_name_only_wins_over_stat_like_git(git_ws):
    result = await git_ws.shell("git -C /repo show --stat --name-only HEAD")
    text = result.stdout.decode()
    assert text.endswith("\n\na.txt\n")
    assert "file changed" not in text


@pytest.mark.asyncio
async def test_no_patch_suppresses_every_diff_section(git_ws):
    plain = await git_ws.shell("git -C /repo show --no-patch HEAD")
    stat = await git_ws.shell("git -C /repo show --stat --no-patch HEAD")
    text = plain.stdout.decode()
    assert "    third" in text
    assert "diff --git" not in text
    assert stat.stdout == plain.stdout


@pytest.mark.asyncio
async def test_s_is_the_short_spelling_of_no_patch(git_ws):
    dashed = await git_ws.shell("git -C /repo show -s HEAD")
    spelled = await git_ws.shell("git -C /repo show --no-patch HEAD")
    assert dashed.stdout == spelled.stdout


@pytest.mark.asyncio
async def test_s_with_format_answers_one_field(git_ws):
    result = await git_ws.shell("git -C /repo show -s --format=%s HEAD")
    assert result.stdout == b"third\n"
    assert result.exit_code == 0


@pytest.mark.asyncio
async def test_format_header_rides_over_the_patch(git_ws):
    result = await git_ws.shell("git -C /repo show --format=%s HEAD")
    text = result.stdout.decode()
    assert text.startswith("third\n\ndiff --git")


@pytest.mark.asyncio
async def test_no_ext_diff_is_accepted_and_changes_nothing(git_ws):
    flagged = await git_ws.shell("git -C /repo show --no-ext-diff HEAD")
    plain = await git_ws.shell("git -C /repo show HEAD")
    assert flagged.exit_code == 0
    assert flagged.stdout == plain.stdout


@pytest.mark.asyncio
async def test_stat_reports_a_binary_file_in_bytes(git_ws, repo_path):
    (repo_path / "blob.bin").write_bytes(b"\x00\x01\x02data")
    porcelain.add(str(repo_path), paths=[str(repo_path / "blob.bin")])
    porcelain.commit(
        str(repo_path), message=b"binary", author=AUTHOR, committer=AUTHOR
    )
    result = await git_ws.shell("git -C /repo show --stat HEAD")
    text = result.stdout.decode()
    assert " blob.bin | Bin 0 -> 7 bytes" in text
    assert " 1 file changed, 0 insertions(+), 0 deletions(-)" in text


@pytest.mark.asyncio
async def test_show_format_header_prints_without_trailing_newline(git_ws):
    # format: is a separator, and a single entry has nothing to
    # separate from - git prints the seven id characters and stops.
    result = await git_ws.shell("git -C /repo show -s --pretty='format:%h'")
    assert len(result.stdout) == 7
    assert not result.stdout.endswith(b"\n")


@pytest.mark.asyncio
async def test_show_tformat_terminates_an_empty_expansion(git_ws):
    # A subject-only message has no body: %b renders empty and still
    # claims its terminator, while an empty template stays silent.
    result = await git_ws.shell("git -C /repo show -s --format='%b'")
    assert result.stdout == b"\n"
    silent = await git_ws.shell("git -C /repo show -s --format=")
    assert not silent.stdout


@pytest.mark.asyncio
async def test_show_bare_format_is_refused_like_git(git_ws):
    result = await git_ws.shell("git -C /repo show --format")
    assert result.exit_code == 128
    assert result.stderr == b"fatal: unrecognized argument: --format\n"


@pytest.mark.asyncio
async def test_a_path_under_a_missing_subtree_is_one_the_revision_lacks(
    git_rw, repo_path
):
    tree = Tree()
    tree.add(b"dir", 0o040000, b"1" * 40)
    with Repo(str(repo_path)) as repo:
        repo.object_store.add_object(tree)
        write_branch(repo, "gone", tree.id, b"gone")
    assert await run(git_rw, "show gone:dir/file") == (
        128,
        b"",
        b"fatal: path 'dir/file' does not exist in 'gone'\n",
    )


@pytest.mark.asyncio
async def test_show_leaves_out_a_commit_its_paths_do_not_touch():
    # A merge has to differ from every parent at the paths, not all at one
    # path, unless it is diffed against each or the first alone.
    asked = {
        "show -s --format=%s main -- d": "",
        "show --format=%s --name-only main -- m": "c3 m",
        "show -s --format=%s main~1 -- d": "",
        "show -s --format=%s main~1 -- d m": "mg",
        "show -m --format=%s --name-only main~1 -- d": "mg d/h",
        "show --first-parent -s --format=%s main~1 -- d": "mg",
        "show --first-parent -s --format=%s main~1 -- m": "",
        # What has no history has no paths to miss either.
        "show main:d -- m": "tree main:d h",
        "show blob -- d": "1",
    }
    assert await answers(TOPIC, asked) == printed(asked)


@pytest.mark.asyncio
async def test_show_reads_words_as_log_does():
    asked = {
        "show --format=%s --name-only main m": (0, "c3 m", ""),
        "show --format=%s --name-only m": (0, "c3 m", ""),
        "show -s --format=%s topic --": (0, "t1", ""),
        "show -s --format=%s topic": (
            128,
            "",
            "fatal: ambiguous argument 'topic': both revision and filename\n"
            + SEPARATE,
        ),
        "show -s --format=%s main nosuch": (
            128,
            "",
            "fatal: ambiguous argument 'nosuch': unknown revision or path "
            "not in the working tree.\n" + SEPARATE,
        ),
        "show main d nosuch": (
            128,
            "",
            "fatal: nosuch: no such path in the working tree.\n"
            "Use 'git <command> -- <path>...' to specify paths that do not "
            "exist locally.\n",
        ),
        "show main:nosuch --": (
            128,
            "",
            "fatal: bad revision 'main:nosuch'\n",
        ),
    }
    assert await answers(TOPIC, asked) == asked


@pytest.mark.asyncio
async def test_show_walks_a_range_as_log_does():
    asked = {
        "show -s --format=%m%s v1..main": ">c3 >mg >t1 >c2",
        "show -s --format=%m%s topic~1...origin/main": ">c2",
        "show -s --format=%s main ^v1": "c3 mg t1 c2",
        "show --format=%s --name-only v1..main -- d": "t1 d/h",
        "show -s --format=%s blob main~1..main": "c3",
        "show -s --format=%s main..main": "",
        # Histories with nothing in common hide nothing, so both ends are
        # shown as named.
        "show -s --format=%s main...alone": "c3 alone",
        "show -s --format=%s main~1^@": "c2 t1",
    }
    assert await answers(TOPIC, asked) == printed(asked)


@pytest.mark.asyncio
async def test_show_takes_the_options_of_log():
    asked = {
        "show -s --format=%s --branches": "again alone c3 t1",
        "show -s --format=%s --all": "again alone c3 t1 c2 1 c1",
        "show -s --format=%s --exclude=alone --branches": "again c3 t1",
        "show -s --format=%s --tags": "1 c1",
        "show -s --format=%s --skip=1 main main~1^2 alone": "t1 alone",
        "show -s --format=%s --grep=c main blob alone v1": "c3 1 c1",
        "show -s --format=%s --merges --branches": "again",
        "show -s --format=%s v1 main~1..main --no-walk": "c1 c3",
        "show -s --format=%s main main~1^! --no-walk": "c3 mg",
        "show -s --format=%m%s --boundary main": ">c3 -mg",
        "show --format=%s --name-only -S3 main main~1^2": "c3 m",
        # A count and --do-walk make it a walk, which leaves out the blob.
        "show -s --format=%s -2 blob main": "c3 mg",
        "show -s --format=%s --do-walk main~1": "mg t1 c2 c1",
        "show -s --format=%s --not v1 --not main": "c3 mg t1 c2",
        # Hiding a file does too, though it hides no commit.
        "show -s --format=%s main~1 ^blob": "mg t1 c2 c1",
        # What is hidden twice is shown.
        "show -s --format=%s --not ^main": "c3",
        "show -s --format=%s --not main": "",
        "show -s --format=%s --not ^blob ^v1 --not alone": "1 c1 alone",
        "show -s --format=%s --not ^main ^main~1^@": "c3 c2 t1",
        # Only the first commit named has its boundary with it.
        "show -s --format=%m%s --boundary --reverse main": "-mg >c3",
        "show -s --format=%m%s --boundary main~1 main": ">mg -t1 -c2 >c3",
        "show -s --format=%m%s --boundary main main~1": ">c3 -mg -mg",
        "show -s --format=%m%s --boundary main main": ">c3 -mg",
        "show -s --format=%m%s --boundary main...alone": "<c3 -mg >alone",
        "show -s --format=%m%s --boundary --grep=c1 main alone": ">alone",
    }
    assert await answers(TOPIC, asked) == printed(asked)
    refused = {
        "show --graph main": "fatal: options '--no-walk' and '--graph' "
        "cannot be used together\n",
        "show --max-parents main": "fatal: unrecognized argument: "
        "--max-parents\n",
        "show -n": "error: -n requires an argument\n",
        "show --not ^^main": "fatal: bad revision '^^main'\n",
    }
    assert await answers(TOPIC, refused) == {
        line: (128, "", why) for line, why in refused.items()
    }


@pytest.mark.asyncio
async def test_a_path_from_here_names_what_a_revision_holds():
    asked = {
        "show main:./h": (0, "2", ""),
        "show main:../m": (0, "3", ""),
        "show main:../": (0, "tree main:../ d/ m", ""),
        "show :./h": (0, "2", ""),
        "cat-file -p :0:../m": (0, "3", ""),
        "show main:h": (
            128,
            "",
            "fatal: path 'd/h' exists, but not 'h'\n"
            "hint: Did you mean 'main:d/h' aka 'main:./h'?\n",
        ),
        "show :h": (
            128,
            "",
            "fatal: path 'd/h' is in the index, but not 'h'\n"
            "hint: Did you mean ':0:d/h' aka ':0:./h'?\n",
        ),
        # cat-file gives no such hint.
        "cat-file -p main:h": (
            128,
            "",
            "fatal: path 'h' does not exist in 'main'\n",
        ),
        "show main:./new": (
            128,
            "",
            "fatal: path 'd/new' exists on disk, but not in 'main'\n",
        ),
        "show :./new": (
            128,
            "",
            "fatal: ambiguous argument ':./new': unknown revision or path "
            "not in the working tree.\n" + SEPARATE,
        ),
        "show main:../../x": (
            128,
            "",
            "fatal: '../../x' is outside repository at '/repo'\n",
        ),
    }
    assert await answers(TOPIC, asked, "/repo/d") == asked
    line = "show main:./h"
    outside = (
        "fatal: relative path syntax can't be used outside working tree\n"
    )
    assert await answers(TOPIC, [line], "/repo/.git") == {
        line: (128, "", outside)
    }
