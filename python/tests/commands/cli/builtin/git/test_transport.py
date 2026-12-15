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
import base64
import os
import shutil
import subprocess
import threading
from collections.abc import AsyncIterator, Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import pytest

from mirage.commands.cli.builtin.gh import GH
from mirage.commands.cli.builtin.git import GIT
from mirage.commands.cli.builtin.git.errors import GitError
from mirage.commands.cli.builtin.git.transport import (
    HttpTransport,
    display_url,
    extra_headers,
    parse_advertisement,
    pkt_line,
    pkt_lines,
    pkt_stream,
)
from mirage.io.types import materialize
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace

ENV = {
    **os.environ,
    "GIT_CONFIG_GLOBAL": "/dev/null",
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_AUTHOR_NAME": "A",
    "GIT_AUTHOR_EMAIL": "a@example.com",
    "GIT_COMMITTER_NAME": "A",
    "GIT_COMMITTER_EMAIL": "a@example.com",
}
INFO_REFS = "/repo.git/info/refs?service=git-upload-pack"


def test_pkt_lines_round_trip_with_flushes():
    stream = pkt_line(b"one\n") + b"0000" + pkt_line(b"two")
    assert list(pkt_lines(stream)) == [b"one\n", None, b"two"]


def test_a_bad_length_is_git_s_protocol_error():
    with pytest.raises(GitError, match="bad line length character: zz00"):
        list(pkt_lines(b"zz00"))


async def _bytewise(data: bytes) -> AsyncIterator[bytes]:
    for byte in data:
        await asyncio.sleep(0)
        yield bytes([byte])


async def _streamed(data: bytes) -> list[bytes | None]:
    return [line async for line in pkt_stream(_bytewise(data))]


@pytest.mark.asyncio
async def test_pkt_lines_arriving_a_byte_at_a_time_are_split():
    stream = pkt_line(b"one\n") + b"0000" + pkt_line(b"two")
    assert await _streamed(stream) == [b"one\n", None, b"two"]


@pytest.mark.asyncio
async def test_a_stream_cut_inside_a_line_is_a_hang_up():
    with pytest.raises(GitError, match="the remote end hung up unexpectedly"):
        await _streamed(pkt_line(b"one\n")[:6])
    with pytest.raises(GitError, match="bad line length character: zz00"):
        await _streamed(b"zz00")


def test_an_advertisement_reads_refs_peeled_tags_and_the_head_symref():
    oid, tag, peeled = "a" * 40, "b" * 40, "c" * 40
    lines = [
        f"{oid} HEAD\0side-band-64k symref=HEAD:refs/heads/main\n".encode(),
        f"{oid} refs/heads/main\n".encode(),
        f"{tag} refs/tags/v1\n".encode(),
        f"{peeled} refs/tags/v1^{{}}\n".encode(),
        None,
    ]
    adv = parse_advertisement(iter(lines))
    assert adv.refs == {
        "HEAD": oid,
        "refs/heads/main": oid,
        "refs/tags/v1": tag,
    }
    assert adv.peeled == {"refs/tags/v1": peeled}
    assert adv.head == "refs/heads/main"


def test_an_empty_repository_advertises_nothing():
    zero = "0" * 40
    line = f"{zero} capabilities^{{}}\0agent=git/2\n".encode()
    assert parse_advertisement(iter([line, None])).refs == {}


@pytest.mark.parametrize(
    "url,expected",
    [
        ("https://user:token@github.com/o/r.git", "https://github.com/o/r"),
        ("https://github.com/o/r/", "https://github.com/o/r"),
        ("/w/src/.git", "/w/src/"),
        ("../src", "../src"),
    ],
)
def test_a_url_is_displayed_without_credentials_or_git_suffix(url, expected):
    assert display_url(url) == expected


def test_extra_headers_split_name_and_value_later_ones_winning():
    assert extra_headers(
        [
            b"Authorization: Bearer a",
            b"X-A:1",
            b"Authorization: Bearer b",
            b"broken",
        ]
    ) == {"Authorization": "Bearer b", "X-A": "1"}


def _backend(
    root: Path,
    renames: tuple[tuple[bytes, bytes], ...] = (),
    seen: list[tuple[str, str | None]] | None = None,
) -> ThreadingHTTPServer:
    """git's own smart HTTP server, as a CGI behind a local listener.

    Args:
        root (Path): the directory holding the served repositories.
        renames (tuple[tuple[bytes, bytes], ...]): ref names rewritten in
            the advertisement, each to one of the same length so the
            pkt-line lengths still hold.
        seen (list[tuple[str, str | None]] | None): collects each
            request's method and Authorization header.
    """

    class Handler(BaseHTTPRequestHandler):
        def _cgi(self) -> None:
            if seen is not None:
                seen.append((self.command, self.headers.get("Authorization")))
            parts = urlsplit(self.path)
            size = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(size)
            env = {
                **ENV,
                "GIT_PROJECT_ROOT": str(root),
                "GIT_HTTP_EXPORT_ALL": "1",
                "PATH_INFO": parts.path,
                "QUERY_STRING": parts.query,
                "REQUEST_METHOD": self.command,
                "CONTENT_TYPE": self.headers.get("Content-Type", ""),
                "CONTENT_LENGTH": str(len(body)),
                "REMOTE_ADDR": "127.0.0.1",
            }
            out = subprocess.run(
                ["git", "http-backend"],
                input=body,
                env=env,
                capture_output=True,
            ).stdout
            head, _, payload = out.partition(b"\r\n\r\n")
            status, headers = 200, []
            for line in head.decode().split("\r\n"):
                name, _, value = line.partition(":")
                if name.lower() == "status":
                    status = int(value.split()[0])
                elif name:
                    headers.append((name, value.strip()))
            if self.command == "GET":
                for old, new in renames:
                    payload = payload.replace(old, new)
            self.send_response(status)
            for name, value in headers:
                self.send_header(name, value)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        do_GET = do_POST = _cgi

        def log_message(self, *args: object) -> None:
            return None

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def _redirector(target: str) -> ThreadingHTTPServer:
    """A listener that sends the ref advertisement on to another origin.

    The Location is built from constants alone, never from the request,
    and any other path is a 404.

    Args:
        target (str): the origin redirected to, scheme and host.
    """

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            known = self.path.endswith(INFO_REFS)
            self.send_response(302 if known else 404)
            if known:
                self.send_header("Location", f"{target}{INFO_REFS}")
            self.send_header("Content-Length", "0")
            self.end_headers()

        def log_message(self, *args: object) -> None:
            return None

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


@pytest.fixture(scope="module")
def built(tmp_path_factory) -> Path:
    """The working repository and its bare clone, built once per module.

    Building takes six real git processes; each test copies the result.

    Args:
        tmp_path_factory (pytest.TempPathFactory): pytest's temporary
            directory maker for wider scopes.
    """
    if shutil.which("git") is None:
        pytest.skip("git is not installed")
    base = tmp_path_factory.mktemp("transport")
    work, root = base / "work", base / "srv"
    subprocess.run(
        [
            "bash",
            "-ec",
            f"git init -q -b main {work} && cd {work} && "
            "echo one > a && git add a && git commit -qm first && "
            "git tag -a -m t v1 && echo two > a && git commit -qam second && "
            f"git clone -q --bare {work} {root}/repo.git",
        ],
        check=True,
        capture_output=True,
        env=ENV,
    )
    return base


@pytest.fixture
def repos(built, tmp_path) -> tuple[Path, Path]:
    work, root = tmp_path / "work", tmp_path / "srv"
    shutil.copytree(built / "work", work, symlinks=True)
    shutil.copytree(built / "srv", root, symlinks=True)
    return work, root


@pytest.fixture
def served(repos) -> Iterator[tuple[Path, str]]:
    work, root = repos
    server = _backend(root)
    yield work, f"http://127.0.0.1:{server.server_address[1]}/repo.git"
    server.shutdown()


@pytest.mark.asyncio
async def test_fetch_exact_commits_over_smart_http(served):
    pytest.importorskip("httpx")
    work, url = served
    base, head = subprocess.check_output(
        ["git", "rev-parse", "HEAD^", "HEAD"], cwd=work, env=ENV, text=True
    ).splitlines()
    with Workspace({"/w/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("git", GIT)
        result = await ws.shell(
            f"cd /w && git init -q -b scratch && git config remote.origin.url {url} && "
            f"git fetch -q --depth 1 --no-tags origin +{base}:refs/heads/base "
            f"+{head}:refs/heads/review && git rev-parse base review && "
            "git diff --name-only base review && "
            "git restore --source=review -- a && cat a"
        )
        assert (result.exit_code, result.stdout, result.stderr or b"") == (
            0,
            f"{base}\n{head}\na\ntwo\n".encode(),
            b"",
        )
        missing = "2" * 40
        refused = await ws.shell(
            f"cd /w && git fetch --depth 1 --no-tags {url} +{missing}:refs/heads/review"
        )
        assert refused.exit_code == 128
        assert b"not our ref" in refused.stderr
        assert (
            await ws.shell("git -C /w rev-parse review")
        ).stdout == f"{head}\n".encode()


@pytest.mark.asyncio
async def test_only_an_opted_in_capable_remote_supplies_a_blobless_pack(
    served,
):
    pytest.importorskip("httpx")
    work, url = served
    remote = HttpTransport(url, {}, {})
    with pytest.raises(GitError, match="does not advertise filter support"):
        remote.enable_blob_filter()
    await remote.advertise()
    with pytest.raises(GitError, match="does not advertise filter support"):
        remote.enable_blob_filter()
    subprocess.run(
        ["git", "config", "uploadpack.allowFilter", "true"],
        cwd=work.parent / "srv/repo.git",
        check=True,
        env=ENV,
    )
    head = (await remote.advertise()).refs["HEAD"]
    for count in (3, 2):
        if count == 2:
            remote.enable_blob_filter()
        fetched = await remote.fetch_pack([head], [], lambda _: False, 1)
        pack = await materialize(fetched.pack)
        assert fetched.shallow == (head,)
        assert int.from_bytes(pack[8:12], "big") == count


@pytest.mark.asyncio
async def test_clone_and_fetch_over_smart_http(served):
    pytest.importorskip("httpx")
    work, url = served
    with Workspace({"/w/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("git", GIT)
        result = await ws.shell(f"cd /w && git clone {url} c")
        assert (result.exit_code, result.stderr) == (
            0,
            b"Cloning into 'c'...\n",
        )
        result = await ws.shell("cd /w/c && git log --oneline --format=%s")
        assert result.stdout == b"second\nfirst\n"
        result = await ws.shell(
            "cd /w/c && git for-each-ref --format='%(refname)'"
        )
        assert result.stdout == (
            b"refs/heads/main\nrefs/remotes/origin/HEAD\n"
            b"refs/remotes/origin/main\nrefs/tags/v1\n"
        )
        subprocess.run(
            [
                "bash",
                "-ec",
                "echo three > a && git commit -qam third && "
                "git tag v2 && git push -q ../srv/repo.git main v2",
            ],
            cwd=work,
            check=True,
            capture_output=True,
            env=ENV,
        )
        result = await ws.shell("cd /w/c && git fetch")
        lines = (result.stderr or b"").decode().splitlines()
        assert lines[0] == f"From {display_url(url)}"
        assert lines[2] == " * [new tag]         v2         -> v2"
        result = await ws.shell(
            "cd /w/c && git log -1 --format=%s origin/main"
        )
        assert result.stdout == b"third\n"


@pytest.mark.asyncio
async def test_a_shallow_clone_over_smart_http_matches_git(served, tmp_path):
    pytest.importorskip("httpx")
    _, url = served
    native = tmp_path / "native"
    subprocess.run(
        ["git", "clone", "-q", "--depth", "1", url, str(native)],
        check=True,
        capture_output=True,
        env=ENV,
    )
    refs = subprocess.run(
        ["git", "-C", str(native), "for-each-ref", "--format=%(refname)"],
        check=True,
        capture_output=True,
        env=ENV,
    ).stdout
    with Workspace({"/w/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("git", GIT)
        result = await ws.shell(f"cd /w && git clone -q --depth 1 {url} c")
        assert (result.exit_code, result.stderr or b"") == (0, b"")
        result = await ws.shell("cat /w/c/.git/shallow")
        assert result.stdout == (native / ".git" / "shallow").read_bytes()
        result = await ws.shell("cd /w/c && git log --format=%s%d")
        assert (
            result.stdout
            == b"second (grafted, HEAD -> main, origin/main, origin/HEAD)\n"
        )
        result = await ws.shell(
            "cd /w/c && git for-each-ref --format='%(refname)'"
        )
        assert result.stdout == refs
        result = await ws.shell("cd /w/c && git config remote.origin.fetch")
        assert result.stdout == b"+refs/heads/main:refs/remotes/origin/main\n"


@pytest.mark.asyncio
async def test_fetch_depth_moves_the_cut_on_an_unchanged_tip(
    served: tuple[Path, str],
) -> None:
    _, url = served
    with Workspace({"/w/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("git", GIT)
        result = await ws.shell(f"cd /w && git clone -q --depth 1 {url} c")
        assert result.exit_code == 0
        for depth, expected in (
            (3, b"second\nfirst\nfalse\n"),
            (1, b"second\ntrue\n"),
        ):
            result = await ws.shell(
                f"cd /w/c && git fetch -q --depth {depth} origin"
                " && git log --format=%s && git rev-parse --is-shallow-repository"
            )
            assert (result.exit_code, result.stdout) == (0, expected)


@pytest.mark.asyncio
async def test_a_fetch_into_a_shallow_clone_gets_what_lies_past_the_cut(
    served,
):
    pytest.importorskip("httpx")
    work, url = served
    with Workspace({"/w/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("git", GIT)
        result = await ws.shell(f"cd /w && git clone -q --depth 1 {url} c")
        assert result.exit_code == 0
        subprocess.run(
            [
                "bash",
                "-ec",
                "echo one > a && git commit -qam back && "
                "git push -q ../srv/repo.git main && "
                "git -C ../srv/repo.git repack -adbq",
            ],
            cwd=work,
            check=True,
            capture_output=True,
            env=ENV,
        )
        result = await ws.shell("cd /w/c && git fetch -q")
        assert result.exit_code == 0
        result = await ws.shell("cd /w/c && git show origin/main:a")
        assert (result.exit_code, result.stdout) == (0, b"one\n")


@pytest.mark.asyncio
async def test_a_missing_http_repository_is_not_found(served):
    pytest.importorskip("httpx")
    _, url = served
    with Workspace({"/w/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("git", GIT)
        result = await ws.shell(f"cd /w && git clone {url}/nope.git m")
        left = await ws.shell("test -e /w/m || echo removed")
    assert result.exit_code == 128
    assert (
        result.stderr
        == f"Cloning into 'm'...\nfatal: repository "
        f"'{url}/nope.git/' not found\n".encode()
    )
    assert left.stdout == b"removed\n"


@pytest.mark.asyncio
async def test_a_ref_named_outside_the_repository_is_ignored(repos):
    pytest.importorskip("httpx")
    _, root = repos
    subprocess.run(
        [
            "bash",
            "-ec",
            "git tag abcdefghijklmnop main && git branch wxyz main",
        ],
        cwd=root / "repo.git",
        check=True,
        capture_output=True,
        env=ENV,
    )
    server = _backend(
        root,
        (
            (b"refs/tags/abcdefghijklmnop", b"refs/tags/../../../../outs"),
            (b"refs/heads/wxyz", b"refs/heads/..yz"),
        ),
    )
    url = f"http://127.0.0.1:{server.server_address[1]}/repo.git"
    try:
        with Workspace({"/w/": RAMVFS()}, mode=MountMode.WRITE) as ws:
            ws.register_cli("git", GIT)
            cloned = await ws.shell(f"cd /w && git clone {url} c")
            fetched = await ws.shell("cd /w/c && git fetch")
            refs = await ws.shell(
                "cd /w/c && git for-each-ref --format='%(refname)'"
            )
            outside = await ws.shell("test -e /w/outs || echo absent")
    finally:
        server.shutdown()
    assert (cloned.exit_code, cloned.stderr) == (
        0,
        (
            b"Cloning into 'c'...\n"
            b"error: * Ignoring funny ref 'refs/remotes/origin/..yz' locally\n"
            b"error: * Ignoring funny ref 'refs/tags/../../../../outs' locally\n"
        ),
    )
    assert (fetched.exit_code, fetched.stderr) == (
        0,
        b"error: * Ignoring funny ref 'refs/remotes/origin/..yz' locally\n",
    )
    assert refs.stdout == (
        b"refs/heads/main\nrefs/remotes/origin/HEAD\n"
        b"refs/remotes/origin/main\nrefs/tags/v1\n"
    )
    assert outside.stdout == b"absent\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    ["git clone http://me:secret@{hop}/repo.git c", "gh repo clone o/repo c"],
)
async def test_credentials_stay_with_the_origin_they_were_meant_for(
    repos, line
):
    pytest.importorskip("httpx")
    _, root = repos
    seen: list[tuple[str, str | None]] = []
    server = _backend(root, seen=seen)
    hop = _redirector(f"http://127.0.0.1:{server.server_address[1]}")
    origin = f"127.0.0.1:{hop.server_address[1]}"
    try:
        with Workspace({"/w/": RAMVFS()}, mode=MountMode.WRITE) as ws:
            ws.register_cli("git", GIT)
            ws.register_cli(
                "gh", GH, {"token": "t0k", "base_url": f"http://{origin}"}
            )
            result = await ws.shell("cd /w && " + line.format(hop=origin))
    finally:
        hop.shutdown()
        server.shutdown()
    assert result.exit_code == 0, result.stderr
    assert seen == [("GET", None), ("POST", None)]


@pytest.mark.asyncio
async def test_gh_repo_clone_sends_the_token_only_as_authorization(repos):
    pytest.importorskip("httpx")
    _, root = repos
    shutil.copytree(root / "repo.git", root / "o" / "repo.git")
    seen: list[tuple[str, str | None]] = []
    server = _backend(root, seen=seen)
    base = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        with Workspace({"/w/": RAMVFS()}, mode=MountMode.WRITE) as ws:
            ws.register_cli("git", GIT)
            ws.register_cli("gh", GH, {"token": "t0k", "base_url": base})
            result = await ws.shell("cd /w && gh repo clone o/repo c -- -q")
            log = await ws.shell("cd /w/c && git log --format=%s")
            config = await ws.shell("cat /w/c/.git/config")
    finally:
        server.shutdown()
    assert (result.exit_code, result.stderr) == (0, None)
    assert log.stdout == b"second\nfirst\n"
    assert f"url = {base}/o/repo.git".encode() in config.stdout
    assert b"t0k" not in config.stdout
    auth = "Basic " + base64.b64encode(b"x-access-token:t0k").decode()
    assert seen == [("GET", auth), ("POST", auth)]


@pytest.mark.asyncio
async def test_gh_repo_clone_withholds_the_token_from_another_origin(repos):
    pytest.importorskip("httpx")
    _, root = repos
    seen: list[tuple[str, str | None]] = []
    server = _backend(root, seen=seen)
    other = f"http://127.0.0.1:{server.server_address[1]}/repo.git"
    try:
        with Workspace({"/w/": RAMVFS()}, mode=MountMode.WRITE) as ws:
            ws.register_cli("git", GIT)
            ws.register_cli(
                "gh",
                GH,
                {"token": "t0k", "base_url": "https://ghe.test/api/v3"},
            )
            result = await ws.shell(
                f"cd /w && gh repo clone o/r {other} -- -b"
            )
    finally:
        server.shutdown()
    assert (result.exit_code, result.stderr) == (
        128,
        b"Cloning into 'repo'...\nfatal: Remote branch "
        b"https://ghe.test/o/r.git not found in upstream origin\n",
    )
    assert seen == [("GET", None)]


@pytest.mark.asyncio
async def test_a_plain_directory_is_no_repository_to_clone(git_rw):
    await git_rw.shell("mkdir /repo/plain")
    result = await git_rw.shell("git -C /repo clone /repo/plain /repo/c")
    assert (result.exit_code, result.stderr) == (
        128,
        b"fatal: repository '/repo/plain' does not exist\n",
    )
