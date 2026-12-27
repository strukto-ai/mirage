import subprocess

import pytest

from mirage.commands.cli.builtin.git import GIT

from .conftest import mounted


@pytest.mark.asyncio
async def test_stash_reads_native_reflog_and_diff(repo_path):
    path = repo_path / "a.txt"
    path.write_text(path.read_text() + "stashed change\n")
    subprocess.run(
        [
            "git",
            "-C",
            str(repo_path),
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "stash",
            "push",
            "-m",
            "saved",
        ],
        check=True,
        capture_output=True,
    )
    _native(repo_path, "checkout", "-qb", "other").check_returncode()
    _native(repo_path, "checkout", "-q", "main").check_returncode()
    tree, blob = (
        _native(repo_path, "rev-parse", "HEAD^{tree}", "HEAD:a.txt")
        .stdout.decode()
        .splitlines()
    )
    with mounted(repo_path) as ws:
        ws.register_cli("git", GIT)
        for arguments in (
            ["stash", "list"],
            ["stash", "list", "HEAD"],
            ["stash", "list", "--", "HEAD"],
            ["stash", "list", "main"],
            ["stash", "list", "refs/heads/main"],
            ["stash", "list", "HEAD", "main"],
            ["stash", "list", "HEAD^0"],
            ["stash", "list", "HEAD@{0}"],
            ["stash", "list", "@{0}"],
            ["stash", "list", "stash@{0}"],
            ["stash", "list", "@"],
            ["stash", "list", "@{-1}"],
            ["stash", "list", "@{-1}@{0}"],
            ["stash", "list", "HEAD@{1}^0"],
            ["stash", "list", "HEAD^{tree}"],
            ["stash", "list", "HEAD:"],
            ["stash", "list", "HEAD:a.txt"],
            ["stash", "list", tree, blob],
            ["stash", "show"],
            ["stash", "show", "-p"],
            ["stash", "show", "--name-only", "stash@{0}"],
            ["stash", "show", "--name-only", "0"],
            ["stash", "show", "--name-only", "--", "0"],
            ["stash", "show", "-U0"],
            ["stash", "show", "-s"],
            ["stash", "show", "--binary", "--no-renames"],
            ["stash", "list", "--stat"],
            ["stash", "list", "-p", "-1"],
            ["stash", "list", "--cc", "--name-only"],
            ["stash", "list", "--date=iso"],
            ["stash", "list", "--format=%gd%x09%H%x09%gs%x09%gn"],
            ["stash", "list", "--oneline", "main"],
        ):
            native = subprocess.check_output(
                ["git", "-C", str(repo_path), *arguments]
            )
            result = await ws.shell("git -C /repo " + " ".join(arguments))
            assert result.exit_code == 0, await result.stderr_str()
            assert result.stdout == native

        for command, code, diagnostic in (
            ("list --bogus", 128, "fatal: unrecognized argument: --bogus\n"),
            ("list missing", 128, "fatal: bad revision 'missing'\n"),
            ("list HEAD missing", 128, "fatal: bad revision 'missing'\n"),
            ("list HEAD:missing", 128, "fatal: bad revision 'HEAD:missing'\n"),
            ("list HEAD:a.txt/", 128, "fatal: bad revision 'HEAD:a.txt/'\n"),
            ("list HEAD:/a.txt", 128, "fatal: bad revision 'HEAD:/a.txt'\n"),
            ("list HEAD:a.txt//", 128, "fatal: bad revision 'HEAD:a.txt//'\n"),
            ("list @{-3}", 128, "fatal: bad revision '@{-3}'\n"),
            ("show --bogus", 129, "usage: git stash show "),
            ("show --bogus 0", 129, "usage: git stash show "),
            (
                "show --bogus 1",
                128,
                "fatal: log for 'refs/stash' only has 1 entries\n",
            ),
            ("show 0 1", 128, "Too many revisions specified: '0' '1'\n"),
            (
                "show 0 -- a.txt",
                128,
                "Too many revisions specified: '0' 'a.txt'\n",
            ),
            (
                "show -- absent",
                128,
                "error: absent is not a valid reference\n",
            ),
        ):
            result = await ws.shell(f"git -C /repo stash {command}")
            assert result.exit_code == code
            assert not result.stdout
            assert (await result.stderr_str()).startswith(diagnostic)


def _native(repo_path, *arguments: str) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(
        [
            "git",
            "-C",
            str(repo_path),
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            *arguments,
        ],
        capture_output=True,
    )


@pytest.mark.asyncio
async def test_stash_skips_blank_reflog_rows_as_git_does(repo_path):
    path = repo_path / "a.txt"
    for change in ("first stash\n", "second stash\n"):
        path.write_text(path.read_text() + change)
        assert _native(repo_path, "stash", "push", "-q").returncode == 0
    log = repo_path / ".git" / "logs" / "refs" / "stash"
    rows = log.read_bytes().splitlines()
    log.write_bytes(b"\n\n".join(rows) + b"\n\n")
    with mounted(repo_path) as ws:
        ws.register_cli("git", GIT)
        for arguments in (
            ["stash", "list"],
            ["stash", "list", "stash@{1}"],
            ["stash", "show"],
            ["stash", "show", "stash@{1}"],
            ["stash", "show", "1"],
            ["stash", "show", "stash@{2}"],
        ):
            native = _native(repo_path, *arguments)
            result = await ws.shell("git -C /repo " + " ".join(arguments))
            assert (
                result.exit_code,
                result.stdout or b"",
                result.stderr or b"",
            ) == (native.returncode, native.stdout, native.stderr)
