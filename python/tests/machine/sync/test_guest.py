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

import hashlib
import io
import json
import os
import runpy
import shutil
import stat
import struct
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from importlib.resources import files
from pathlib import Path

import pytest

from mirage.machine.constants import (
    SYNC_ADMISSION,
    SYNC_HOME,
    SYNC_PART_BYTES,
    SYNC_TRANSFERS,
)

REPO = Path(__file__).resolve().parents[4]
GUEST = REPO / "python/mirage/machine/sync/guest.py.txt"
CORPUS = REPO / "python/tests/fixtures/sync_archive"
CODEC = runpy.run_path(str(GUEST))
INCARNATION = "1234567890abcdef" * 2
MTIME = 1_700_000_000_123_456_789
RULES: dict[str, list[str]] = {"include": [], "ignore": []}


def directory(path: str, mode: int = 0o751) -> dict:
    return dict(type="directory", path=path, mode=mode, mtimeNs=str(MTIME))


def regular(path: str, data: bytes, mode: int = 0o640) -> dict:
    return dict(
        type="file",
        path=path,
        mode=mode,
        mtimeNs=str(MTIME),
        size=len(data),
        sha256=hashlib.sha256(data).hexdigest(),
    )


class Helper:
    def __init__(self, work: Path) -> None:
        self.work = work.resolve()
        self.home = self.work / "sync"
        self.replica = self.work / "replica"
        self.cgroup_root = self.work / "cgroup"
        self.cgroup = self.cgroup_root / "mirage"
        self.cgroup.mkdir(parents=True)
        (self.cgroup_root / "cgroup.controllers").touch()
        (self.cgroup / "cgroup.procs").touch()
        (self.cgroup / "cgroup.freeze").write_text("0")
        self.events(False, False)
        self.stage = self.work / "stage"
        self.stage.mkdir()
        self.number = 0
        self.start()

    def argv(self, mode: str) -> list[str]:
        return [
            sys.executable,
            "-I",
            str(GUEST),
            mode,
            "--home",
            str(self.home),
            "--cgroup-root",
            str(self.cgroup_root),
            "--cgroup-home",
            str(self.cgroup),
        ]

    def start(self) -> None:
        self.child = subprocess.Popen(
            self.argv("serve"), stdin=subprocess.PIPE, stdout=subprocess.PIPE
        )

    def stop(self) -> None:
        if self.child.poll() is None:
            self.child.kill()
        self.child.communicate(timeout=10)

    def events(
        self, populated: bool, frozen: bool, group: Path | None = None
    ) -> None:
        path = (group or self.cgroup) / "cgroup.events"
        temporary = path.with_suffix(".new")
        temporary.write_text(
            f"populated {int(populated)}\nfrozen {int(frozen)}\n"
        )
        temporary.replace(path)

    def send(self, op: str, **fields) -> None:
        self.number += 1
        assert self.child.stdin is not None
        request = {"v": 1, "id": f"r{self.number}", "op": op, **fields}
        self.child.stdin.write(json.dumps(request).encode() + b"\n")
        self.child.stdin.flush()

    def reply(self) -> dict:
        assert self.child.stdout is not None
        line = self.child.stdout.readline()
        assert line, f"helper exited with code {self.child.poll()}"
        return json.loads(line)

    def call(self, op: str, *, error: str | None = None, **fields) -> dict:
        self.send(op, **fields)
        reply = self.reply()
        assert reply.pop("v") == 1 and reply.pop("id") == fields.get(
            "id", f"r{self.number}"
        )
        if error is not None:
            assert reply["ok"] is False and reply["error"]["code"] == error, (
                reply
            )
            return reply["error"]
        assert reply.pop("ok") is True, reply
        return reply

    def transfer(self, data: bytes) -> dict:
        transfer_id = f"upload-{self.number}"
        directory = self.home / SYNC_TRANSFERS / transfer_id
        directory.mkdir(parents=True, exist_ok=True)
        for part, offset in enumerate(range(0, len(data), SYNC_PART_BYTES)):
            (directory / str(part)).write_bytes(
                data[offset : offset + SYNC_PART_BYTES]
            )
        return dict(
            id=transfer_id,
            parts=part + 1,
            size=len(data),
            sha256=hashlib.sha256(data).hexdigest(),
        )

    def download(self, transfer: dict) -> bytes:
        directory = self.home / SYNC_TRANSFERS / transfer["id"]
        body = b"".join(
            (directory / str(part)).read_bytes()
            for part in range(transfer["parts"])
        )
        assert len(body) == transfer["size"]
        assert hashlib.sha256(body).hexdigest() == transfer["sha256"]
        return body

    def archive(
        self,
        purpose: str,
        entries: list[tuple[dict, bytes]],
        base: int | None = None,
    ) -> dict:
        packed = io.BytesIO()
        headers = []
        for index, (header, body) in enumerate(
            sorted(entries, key=lambda entry: entry[0]["path"].split("/"))
        ):
            headers.append(header)
            if header["type"] == "file":
                (self.stage / str(index)).write_bytes(body)
        CODEC["encode"](
            packed,
            CODEC["control"](
                purpose,
                "main",
                INCARNATION,
                base=base,
                target=1 if base is None else base + 1,
            ),
            headers,
            self.stage,
        )
        return self.transfer(packed.getvalue())

    def hydrate(
        self, entries: list[tuple[dict, bytes]] | None = None, **fields
    ) -> dict:
        return self.call(
            "hydrate",
            root="main",
            path=str(self.replica),
            incarnation=INCARNATION,
            revision=1,
            archive=self.archive("hydrate", entries or []),
            **fields,
        )

    def capture(
        self,
        attempt: str = "attempt",
        base: int = 1,
        scratch: dict | None = None,
        **fields,
    ) -> dict:
        return self.call(
            "capture",
            root="main",
            incarnation=INCARNATION,
            epoch=4,
            attempt=attempt,
            base=base,
            scratch=RULES if scratch is None else scratch,
            **fields,
        )

    def ack(
        self, capture: dict, attempt: str = "attempt", revision: int = 2
    ) -> dict:
        return self.call(
            "ack",
            root="main",
            incarnation=INCARNATION,
            attempt=attempt,
            sha256=capture["archive"]["sha256"],
            revision=revision,
        )

    def captured(self, capture: dict) -> dict[str, dict]:
        _, entries, _ = CODEC["decode"](
            io.BytesIO(self.download(capture["archive"])), self.stage
        )
        return {entry["path"]: entry for entry in entries}


@pytest.fixture
def helper(tmp_path: Path) -> Iterator[Helper]:
    guest = Helper(tmp_path)
    try:
        yield guest
    finally:
        guest.stop()


@pytest.mark.parametrize(
    "case",
    json.loads((CORPUS / "cases.json").read_bytes()),
    ids=lambda case: case["name"],
)
def test_archive_corpus(case: dict, tmp_path: Path) -> None:
    packed = (CORPUS / f"{case['name']}.msync").read_bytes()
    if "reason" in case:
        with pytest.raises(CODEC["Failure"]) as error:
            CODEC["decode"](io.BytesIO(packed), tmp_path)
        assert error.value.error["reason"] == case["reason"]
        return
    control, entries, end = CODEC["decode"](io.BytesIO(packed), tmp_path)
    assert control == case["control"]
    assert entries == [item["header"] for item in case["entries"]]
    assert end == case["end"]
    for index, item in enumerate(case["entries"]):
        if item["body_sha256"] is not None:
            assert (
                hashlib.sha256(
                    (tmp_path / str(index)).read_bytes()
                ).hexdigest()
                == item["body_sha256"]
            )
    result = io.BytesIO()
    assert CODEC["encode"](result, control, entries, tmp_path) == end
    assert result.getvalue() == packed


def test_packaged_helper_and_real_probe(helper: Helper) -> None:
    source = files("mirage.machine.sync").joinpath("guest.py.txt").read_bytes()
    assert source == GUEST.read_bytes()
    assert "\r" not in source.decode("utf-8")
    probe = helper.call("probe")
    assert probe["sha256"] == hashlib.sha256(source).hexdigest()
    assert probe["version"] == 1
    assert probe["cgroup"] == {
        "v2": True,
        "home": str(helper.cgroup),
        "writable": True,
        "freezer": False,
        "reason": "empty-child freezer test failed",
    }
    assert probe["admission"] == {"state": "closed", "generation": 1}
    assert probe["roots"] == []
    assert SYNC_HOME == ".mirage/sync"
    assert (helper.home / SYNC_ADMISSION).read_bytes() == b"closed 1\n"
    assert (
        CODEC["SYNC_ADMISSION"],
        CODEC["SYNC_TRANSFERS"],
        CODEC["SYNC_PART_BYTES"],
    ) == (
        SYNC_ADMISSION,
        SYNC_TRANSFERS,
        SYNC_PART_BYTES,
    )


def test_archive_aggregate_header_limit(tmp_path: Path) -> None:
    def frame(header: dict) -> bytes:
        raw = json.dumps(header).encode()
        return struct.pack(">I", len(raw)) + raw

    first = CODEC["control"]("apply", "main", INCARNATION, base=1, target=2)
    packed = io.BytesIO(
        b"MSYNC1\n"
        + frame(first)
        + b"".join(
            frame(
                dict(type="symlink", path=f"{index:03d}", target="x" * 65_000)
            )
            for index in range(130)
        )
    )
    with pytest.raises(CODEC["Failure"]) as error:
        CODEC["decode"](packed, tmp_path)
    assert error.value.error["reason"] == "limit"


def test_hydrate_refuses_unexpected_tree_and_replays(helper: Helper) -> None:
    data = b"original"
    archive = helper.archive(
        "hydrate", [(directory("dir"), b""), (regular("dir/file", data), data)]
    )
    request = dict(
        root="main",
        path=str(helper.replica),
        incarnation=INCARNATION,
        revision=1,
        archive=archive,
    )
    helper.replica.mkdir()
    sentinel = helper.replica / "keep"
    sentinel.write_bytes(b"untouched")
    helper.call("hydrate", error="unexpected_tree", **request)
    assert list(helper.replica.iterdir()) == [sentinel]
    assert sentinel.read_bytes() == b"untouched"
    sentinel.unlink()
    record = helper.call("hydrate", **request)
    assert record == {
        "root": "main",
        "path": str(helper.replica),
        "incarnation": INCARNATION,
        "cursor": 1,
        "pending": None,
        "sealed": None,
        "scratch_reset": False,
    }
    target = helper.replica / "dir/file"
    assert target.read_bytes() == data
    assert stat.S_IMODE(target.stat().st_mode) == 0o640
    assert target.stat().st_mtime_ns == MTIME
    assert (helper.replica / "dir").stat().st_mtime_ns == MTIME
    target.write_bytes(b"local")
    helper.call("drop_transfer", id=archive["id"])
    assert helper.call("hydrate", **request) == record
    assert target.read_bytes() == b"local"
    helper.call("hydrate", error="fence", **(request | {"revision": 2}))


def test_transfer_verification_and_tokens(helper: Helper) -> None:
    large = b"x" * (SYNC_PART_BYTES + 200)
    archive = helper.archive("hydrate", [(regular("large", large), large)])
    request = dict(
        root="main",
        path=str(helper.replica),
        incarnation=INCARNATION,
        revision=1,
        archive=archive,
    )
    assert archive["parts"] == 2
    part = helper.home / SYNC_TRANSFERS / archive["id"] / "1"
    body = part.read_bytes()
    part.write_bytes(body[:-1])
    helper.call("hydrate", error="transfer", **request)
    part.write_bytes(b"x" + body[1:])
    if part.read_bytes() == body:
        part.write_bytes(b"y" + body[1:])
    helper.call("hydrate", error="transfer", **request)
    assert not helper.replica.exists()
    part.write_bytes(body)
    helper.number += 1
    tokens = helper.transfer(b"opaque host token manifest")
    helper.call("hydrate", **request, tokens=tokens)
    assert (helper.replica / "large").read_bytes() == large
    token_request = dict(root="main", incarnation=INCARNATION)
    result = helper.call("export_tokens", **token_request)["tokens"]
    assert helper.download(result) == b"opaque host token manifest"
    helper.call("drop_transfer", id=result["id"])
    helper.call("drop_transfer", id=result["id"])
    assert helper.call("export_tokens", **token_request)["tokens"] == result


def test_apply_preflights_orders_and_replays_after_kill(
    helper: Helper,
) -> None:
    helper.hydrate(
        [
            (directory("replace"), b""),
            (directory("replace/deep"), b""),
            (regular("replace/deep/file", b"old"), b"old"),
            (regular("becomes-dir", b"old"), b"old"),
        ]
    )
    link = dict(type="symlink", path="replace", target="becomes-dir/file")
    entries = [
        (directory("becomes-dir", 0o755), b""),
        (regular("becomes-dir/file", b"new", 0o6750), b"new"),
        (link, b""),
        (directory("zz"), b""),
        *(
            (dict(type="symlink", path=f"zz/{i:04d}", target="missing"), b"")
            for i in range(1500)
        ),
    ]
    invalid = helper.archive(
        "apply", [(regular("missing/parent/file", b"bad"), b"bad")], base=1
    )
    request = dict(root="main", incarnation=INCARNATION, base=1, revision=2)
    assert (
        helper.call("apply", archive=invalid, error="archive", **request)[
            "reason"
        ]
        == "contradiction"
    )
    assert (helper.replica / "replace/deep/file").read_bytes() == b"old"
    archive = helper.archive("apply", entries, base=1)
    helper.send("apply", archive=archive, **request)
    journal = helper.home / "state/roots/main.json"
    first = helper.replica / "becomes-dir/file"
    deadline = time.monotonic() + 10
    while not first.exists() and time.monotonic() < deadline:
        time.sleep(0.001)
    assert first.read_bytes() == b"new"
    helper.stop()
    assert json.loads(journal.read_bytes())["pending"]["revision"] == 2
    assert not (helper.replica / "zz/1499").is_symlink()
    shutil.rmtree(helper.home / SYNC_TRANSFERS / archive["id"])
    helper.start()
    helper.call("open_admission", generation=2, error="pending_apply")
    assert helper.call("state", root="main")["roots"][0]["pending"] == 2
    record = helper.call("apply", archive=archive, **request)
    assert record["cursor"] == 2 and record["pending"] is None
    assert helper.call("apply", archive=archive, **request) == record
    assert (helper.replica / "replace").readlink() == Path("becomes-dir/file")
    assert (helper.replica / "zz/1499").readlink() == Path("missing")
    assert stat.S_IMODE(first.stat().st_mode) == 0o6750
    assert first.stat().st_mtime_ns == MTIME
    assert first.parent.stat().st_mtime_ns == MTIME
    assert helper.capture(base=2)["noop"] is True


def test_capture_precedence_and_seal(helper: Helper) -> None:
    helper.hydrate(
        [
            (directory("blocked"), b""),
            (regular("blocked/durable", b"old"), b"old"),
        ]
    )
    paths = [
        ".git/objects/object",
        "blocked/durable",
        "blocked/only.py",
        "blocked/sub/keep.py",
        "blocked/sub/nested.pyc",
        "nested/blocked/visible",
        "top/ignored.tmp",
        "top/retained.TMP",
        "node_modules/dist/cache",
        "__pycache__/generated",
        "venv/pyvenv.cfg",
        "venv/local",
        "conda/conda-meta/pinned",
        "conda/local",
        "cached/CACHEDIR.TAG",
        "cached/local",
        "node_modules/keep/pinned.txt",
        "forced/dir/local.tmp",
        "scratch/fresh.tmp",
        "scratch/repository/.git/config",
        "scratch/repository/local",
    ]
    for path in paths:
        file = helper.replica / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(b"changed")
    (helper.replica / "cached/CACHEDIR.TAG").write_bytes(
        CODEC["CACHE_SIGNATURE"] + b"\n"
    )
    rules = dict(
        ignore=[".git", "blocked/**", "*.tmp", "forced", "scratch"],
        include=[
            "blocked/**/keep.py",
            "blocked/**/only.py",
            "node_modules/**/pinned.txt",
            "forced/dir",
        ],
    )
    capture = helper.capture(scratch=rules)
    headers = helper.captured(capture)
    assert set(headers) == {
        ".git",
        ".git/objects",
        ".git/objects/object",
        "blocked",
        "blocked/durable",
        "blocked/only.py",
        "blocked/sub",
        "blocked/sub/keep.py",
        "nested",
        "nested/blocked",
        "nested/blocked/visible",
        "top",
        "top/retained.TMP",
        "node_modules",
        "node_modules/keep",
        "node_modules/keep/pinned.txt",
        "forced",
        "forced/dir",
        "forced/dir/local.tmp",
        "scratch",
        "scratch/repository",
        "scratch/repository/.git",
        "scratch/repository/.git/config",
    }
    helper.stop()
    helper.start()
    assert helper.capture(scratch=rules) == capture
    assert (
        helper.capture("different", scratch=rules, error="sealed_pending")[
            "attempt"
        ]
        == "attempt"
    )
    record = helper.ack(capture)
    assert record["cursor"] == 2 and record["sealed"] is None
    assert not (
        helper.home / SYNC_TRANSFERS / capture["archive"]["id"]
    ).exists()
    assert helper.ack(capture) == record
    assert helper.capture("next", base=2, scratch=rules)["noop"] is True


def test_moves_into_pruned_scratch_and_link_capture(helper: Helper) -> None:
    helper.hydrate(
        [
            (directory("source"), b""),
            (regular("source/durable", b"data"), b"data"),
            (regular("standalone", b"carry"), b"carry"),
        ]
    )
    scratch = helper.replica / "node_modules"
    scratch.mkdir()
    (helper.replica / "source").rename(scratch / "moved")
    (helper.replica / "standalone").rename(scratch / "sole")
    (scratch / "moved/scratch").write_text("stay local")
    (helper.replica / "link").symlink_to("../outside")
    os.link(scratch / "sole", helper.replica / "hardlink")
    assert helper.capture(error="capture_ambiguous")["path"] == "standalone"
    (helper.replica / "hardlink").unlink()
    os.link(scratch / "sole", scratch / "also")
    assert helper.capture(error="capture_ambiguous")["path"] == "standalone"
    (scratch / "also").unlink()
    file = helper.replica / "independent"
    file.write_bytes(b"hardlinked")
    os.link(file, helper.replica / "independent2")
    file.chmod(0o604)
    os.utime(file, ns=(MTIME, MTIME))
    capture = helper.capture()
    headers = helper.captured(capture)
    assert (
        headers["source"]["type"] == headers["standalone"]["type"] == "remove"
    )
    assert (
        headers["node_modules/moved/durable"]["sha256"]
        == hashlib.sha256(b"data").hexdigest()
    )
    assert (
        headers["node_modules/sole"]["sha256"]
        == hashlib.sha256(b"carry").hexdigest()
    )
    assert "node_modules/moved/scratch" not in headers
    assert headers["link"] == dict(
        type="symlink", path="link", target="../outside"
    )
    assert headers["independent"] == regular(
        "independent", b"hardlinked", 0o604
    )
    assert headers["independent2"] == regular(
        "independent2", b"hardlinked", 0o604
    )
    helper.ack(capture)


def test_special_replacement_and_swapped_root_are_refused(
    helper: Helper,
) -> None:
    helper.hydrate([(regular("durable", b"x"), b"x")])
    durable = helper.replica / "durable"
    durable.unlink()
    os.mkfifo(durable)
    assert helper.capture(error="special_replaced")["path"] == "durable"
    assert helper.call("state")["roots"][0]["sealed"] is None
    durable.unlink()
    durable.write_bytes(b"new")
    helper.replica.rename(helper.work / "original")
    helper.replica.mkdir()
    helper.capture(error="swapped_root")


def test_capture_entry_limit(helper: Helper) -> None:
    helper.hydrate()
    for index in range(50_001):
        (helper.replica / f"{index:05d}").touch()
    helper.capture(error="limit")
    assert helper.call("state")["roots"][0]["sealed"] is None


def test_admission_and_freezer_proof(helper: Helper) -> None:
    helper.hydrate()
    assert (
        helper.call("open_admission", generation=1)["admission"]["state"]
        == "open"
    )
    helper.capture(error="admission_open")
    helper.call("close_admission", generation=1)
    helper.call("open_admission", generation=1, error="fence")
    helper.call("open_admission", generation=2)
    helper.call("open_admission", generation=2)
    helper.call("close_admission", generation=2)
    helper.call("close_admission", generation=1, error="fence")
    run = helper.cgroup / "tag/run"
    run.mkdir(parents=True)
    (run.parent / "cgroup.freeze").write_text("0")
    (run.parent / "cgroup.procs").touch()
    helper.events(True, False, run.parent)
    (run / "cgroup.procs").write_text("25\n17\n")
    helper.events(True, False, run)
    helper.events(True, False)
    blocking = [dict(tag="tag", run="run", pids=[17, 25])]
    assert helper.capture(error="busy")["blocking"] == blocking
    assert (
        helper.call("freeze", timeout_ms=10, error="freeze_timeout")[
            "blocking"
        ]
        == blocking
    )
    freezer = helper.cgroup / "cgroup.freeze"
    assert freezer.read_text() == "0"
    assert helper.call("state")["group"] == {
        "populated": True,
        "frozen": False,
        "blocking": blocking,
    }

    def flip_on_write() -> None:
        for written in ("1", "0"):
            end = time.monotonic() + 5
            while freezer.read_text() != written and time.monotonic() < end:
                time.sleep(0.001)
            if freezer.read_text() != written:
                return
            helper.events(True, written == "1")

    thread = threading.Thread(target=flip_on_write)
    thread.start()
    try:
        assert (
            helper.call("freeze", timeout_ms=5000)["group"]["frozen"] is True
        )
        assert helper.capture()["noop"] is True
        assert helper.call("thaw")["group"]["frozen"] is False
    finally:
        thread.join(timeout=10)
    (helper.cgroup / "cgroup.events").unlink()
    assert helper.call("state")["group"]["populated"] is None
    helper.capture(error="group_unknown")
    helper.call("freeze", error="group_unknown")
    helper.call("thaw", error="thaw_uncertain")


def test_tag_freezer_fallback_allows_capture_but_blocks_apply(
    helper: Helper,
) -> None:
    helper.hydrate()
    (helper.cgroup / "cgroup.freeze").unlink()
    helper.events(True, False)
    tag = helper.cgroup / "tag"
    tag.mkdir()
    freezer = tag / "cgroup.freeze"
    freezer.write_text("0")
    helper.events(True, False, tag)
    run = tag / "run"
    run.mkdir()
    (run / "cgroup.procs").write_text("25\n")
    helper.events(True, False, run)

    def kernel_events() -> None:
        for expected in ("1", "0"):
            limit = time.monotonic() + 5
            while freezer.read_text() != expected and time.monotonic() < limit:
                time.sleep(0.001)
            if freezer.read_text() == expected:
                helper.events(True, expected == "1", tag)

    thread = threading.Thread(target=kernel_events)
    thread.start()
    try:
        assert helper.call("freeze")["group"]["frozen"] is True
        archive = helper.archive("apply", [], base=1)
        helper.call(
            "apply",
            root="main",
            incarnation=INCARNATION,
            base=1,
            revision=2,
            archive=archive,
            error="busy",
        )
        assert helper.capture()["noop"] is True
        assert helper.call("thaw")["group"]["frozen"] is False
    finally:
        thread.join(timeout=10)


def test_control_frames_once_and_partial_eof(helper: Helper) -> None:
    assert helper.child.stdin is not None
    helper.child.stdin.write(
        b'{"v":1,"id":"partial","op":"open_admission","generation":5}'
    )
    helper.child.stdin.flush()
    stdout, _ = helper.child.communicate(timeout=10)
    assert stdout == b""
    assert not (helper.home / SYNC_ADMISSION).exists()
    helper.start()
    assert helper.child.stdin is not None
    helper.child.stdin.write(b"{" * 66000 + b"\n\xff\n")
    helper.child.stdin.flush()
    assert helper.reply()["error"]["code"] == "bad_request"
    assert helper.reply()["error"]["code"] == "bad_request"
    assert helper.call("state")["admission"]["state"] == "closed"
    done = subprocess.run(
        helper.argv("once"),
        input=b'{"v":2,"id":"r","op":"state"}\n{"v":1,"id":"s","op":"state"}\n',
        capture_output=True,
        check=True,
        timeout=10,
    )
    assert json.loads(done.stdout)["error"]["code"] == "version"
    done = subprocess.run(
        helper.argv("once"),
        input=b'{"v":1,"id":"s","op":"state"}\n',
        capture_output=True,
        check=True,
        timeout=10,
    )
    assert json.loads(done.stdout)["ok"] is True
