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
import json
import os
import shutil
import signal
import stat
from pathlib import Path

import pytest

from mirage.machine.constants import SYNC_PART_BYTES, SYNC_TRANSFERS
from tests.fixtures.sync_guest import (
    CODEC,
    INCARNATION,
    MTIME,
    Helper,
    directory,
    regular,
)
from tests.fixtures.sync_guest import (
    helper as helper,
)


def interrupt_apply(helper: Helper, **request) -> None:
    install_then_kill = """
import os
import signal

install_entry = guest["install_entry"]

def crash(tree, stage, index, entry):
    install_entry(tree, stage, index, entry)
    os.kill(os.getpid(), signal.SIGKILL)

install_entry.__globals__["install_entry"] = crash
"""
    crash = helper.once(install_then_kill, "apply", **request)
    assert crash.returncode == -signal.SIGKILL, (crash.stdout, crash.stderr)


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
    part.write_bytes(bytes([body[0] ^ 1]) + body[1:])
    helper.call("hydrate", error="transfer", **request)
    assert not helper.replica.exists()
    part.write_bytes(body)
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
        (dict(type="symlink", path="zz/dangling", target="missing"), b""),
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
    interrupt_apply(helper, archive=archive, **request)
    journal = helper.home / "state/roots/main.json"
    first = helper.replica / "becomes-dir/file"
    assert first.read_bytes() == b"new"
    previous = json.loads(journal.read_bytes())
    pending = previous["pending"]
    assert pending["revision"] == 2
    assert not {"entries", "plan", "access"} & pending.keys()
    assert not (helper.replica / "replace").is_symlink()
    assert not (helper.replica / "zz/dangling").is_symlink()
    shutil.rmtree(helper.home / SYNC_TRANSFERS / archive["id"])
    helper.stop()
    helper.start()
    helper.call("open_admission", generation=2, error="pending_apply")
    assert helper.call("state", root="main")["roots"][0]["pending"] == 2
    unplanned = helper.replica / "replace/keep"
    unplanned.parent.mkdir()
    unplanned.write_bytes(b"keep")
    helper.call("apply", archive=archive, error="io", **request)
    assert unplanned.read_bytes() == b"keep"
    unplanned.unlink()
    record = helper.call("apply", archive=archive, **request)
    assert record["cursor"] == 2 and record["pending"] is None
    assert helper.call("apply", archive=archive, **request) == record
    assert (helper.replica / "replace").readlink() == Path("becomes-dir/file")
    assert (helper.replica / "zz/dangling").readlink() == Path("missing")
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


@pytest.mark.parametrize("replace_original", [False, True])
def test_capture_finds_displaced_inode_in_traversed_scratch(
    helper: Helper, replace_original: bool
) -> None:
    helper.hydrate([(regular("durable.bin", b"old"), b"old")])
    scratch = helper.replica / "node_modules"
    scratch.mkdir()
    original = helper.replica / "durable.bin"
    original.rename(scratch / "carried.bin")
    if replace_original:
        original.write_bytes(b"replacement")
    captured = helper.captured(
        helper.capture(scratch={"include": ["*.txt"], "ignore": []})
    )
    assert (
        captured["node_modules/carried.bin"]["sha256"]
        == hashlib.sha256(b"old").hexdigest()
    )
    if replace_original:
        assert (
            captured["durable.bin"]["sha256"]
            == hashlib.sha256(b"replacement").hexdigest()
        )
    else:
        assert captured["durable.bin"]["type"] == "remove"


@pytest.mark.parametrize("at_root", [True, False], ids=["root", "child"])
def test_apply_restores_mode_0400_directory(
    helper: Helper, at_root: bool
) -> None:
    helper.hydrate([] if at_root else [(directory("parent"), b"")])
    restricted = helper.replica if at_root else helper.replica / "parent"
    target = restricted / "file"
    path = target.relative_to(helper.replica).as_posix()
    data = b"new"
    restricted.chmod(0o400)
    before = restricted.stat()
    assert before.st_uid == os.geteuid()

    try:
        for base, entries in enumerate(([], [(regular(path, data), data)]), 1):
            record = helper.call(
                "apply",
                root="main",
                incarnation=INCARNATION,
                base=base,
                revision=base + 1,
                archive=helper.archive("apply", entries, base=base),
            )
            assert record["cursor"] == base + 1 and record["pending"] is None
            after = restricted.stat()
            assert stat.S_IMODE(after.st_mode) == 0o400
            assert after.st_mtime_ns == before.st_mtime_ns
    finally:
        restricted.chmod(0o700)

    assert target.read_bytes() == data


@pytest.mark.parametrize("mode", [0o555, 0o000])
def test_apply_recovers_after_final_directory_chmod(
    helper: Helper, mode: int
) -> None:
    helper.hydrate(
        [
            (directory("parent", mode), b""),
            (directory("parent/nested", mode), b""),
            (regular("parent/nested/file", b"old"), b"old"),
        ]
    )
    archive = helper.archive(
        "apply", [(regular("parent/nested/file", b"new"), b"new")], base=1
    )
    request = dict(
        root="main",
        incarnation=INCARNATION,
        base=1,
        revision=2,
        archive=archive,
    )
    crash_after_chmod = """
import os
import signal

write_root = guest["Guest"].write_root

def crash(self, root):
    if root["cursor"] == 2 and root["pending"] is None:
        os.kill(os.getpid(), signal.SIGKILL)
    return write_root(self, root)

guest["Guest"].write_root = crash
"""
    parent = helper.replica / "parent"
    nested = parent / "nested"
    try:
        crash = helper.once(crash_after_chmod, "apply", **request)
        assert crash.returncode == -signal.SIGKILL, (
            crash.stdout,
            crash.stderr,
        )
        assert stat.S_IMODE(parent.stat().st_mode) == mode
        assert parent.stat().st_mtime_ns == MTIME
        state = helper.call("state")["roots"][0]
        assert state["cursor"] == 1 and state["pending"] == 2
        journal = helper.home / "state/roots/main.json"
        pending = json.loads(journal.read_bytes())["pending"]
        stage = helper.home / "state" / pending["stage"]
        undo = [
            json.loads(record.read_bytes())
            for record in stage.glob("undo-*.json")
        ]
        assert sorted(undo, key=lambda entry: entry["path"]) == [
            directory("parent", mode),
            directory("parent/nested", mode),
        ]
        shutil.rmtree(helper.home / SYNC_TRANSFERS / archive["id"])
        assert helper.call("apply", **request)["cursor"] == 2
        assert stat.S_IMODE(parent.stat().st_mode) == mode
        assert parent.stat().st_mtime_ns == MTIME
        parent.chmod(0o700)
        assert stat.S_IMODE(nested.stat().st_mode) == mode
        assert nested.stat().st_mtime_ns == MTIME
        nested.chmod(0o700)
        assert (nested / "file").read_bytes() == b"new"
        nested.chmod(mode)
        parent.chmod(mode)
        removal = helper.archive(
            "apply", [(dict(type="remove", path="parent"), b"")], base=2
        )
        assert (
            helper.call(
                "apply",
                **(request | dict(base=2, revision=3, archive=removal)),
            )["cursor"]
            == 3
        )
        assert not parent.exists()
    finally:
        if parent.exists():
            parent.chmod(0o700)
            if nested.exists():
                nested.chmod(0o700)


@pytest.mark.parametrize(
    ("entry", "reason"),
    [
        (directory("new/" + "é" * 128), "path"),
        (dict(type="symlink", path="new/link", target=""), "field"),
        (dict(type="symlink", path="new/link", target="x" * 8192), "field"),
    ],
)
def test_apply_rejects_unmaterializable_entries_before_pending(
    helper: Helper, entry: dict, reason: str
) -> None:
    entries = [(directory("new"), b""), (entry, b"")]
    assert helper.hydrate(entries, error="archive")["reason"] == reason
    assert not helper.replica.exists()
    helper.hydrate()
    archive = helper.archive("apply", entries, base=1)
    reply = helper.call(
        "apply",
        root="main",
        incarnation=INCARNATION,
        base=1,
        revision=2,
        archive=archive,
        error="archive",
    )
    assert reply["reason"] == reason
    assert helper.call("state")["roots"][0]["pending"] is None
    assert not (helper.replica / "new").exists()


@pytest.mark.parametrize(
    "top_level",
    [False, True],
    ids=["directory-root", "top-level-and-descendants"],
)
def test_apply_limits_all_planned_removals(
    helper: Helper, top_level: bool
) -> None:
    paths = ["dir", "dir/a", "dir/b", "dir/c", "file"]
    helper.hydrate(
        [(directory(paths[0]), b"")]
        + [(regular(path, b"x"), b"x") for path in paths[1:]]
    )
    targets = ["dir", "file"] if top_level else ["dir"]
    archive = helper.archive(
        "apply",
        [(dict(type="remove", path=path), b"") for path in targets],
        base=1,
    )
    cap = 4 if top_level else 3
    result = helper.once(
        f'\nguest["main"].__globals__["ENTRY_LIMIT"] = {cap}\n',
        "apply",
        root="main",
        incarnation=INCARNATION,
        base=1,
        revision=2,
        archive=archive,
    )
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["error"]["code"] == "limit"
    state = helper.call("state")["roots"][0]
    assert state["cursor"] == 1 and state["pending"] is None
    assert all((helper.replica / path).exists() for path in paths)


def test_replay_reclaims_orphans_and_keeps_referenced_stage_and_tokens(
    helper: Helper,
) -> None:
    archive = helper.archive("hydrate", [])
    tokens = helper.transfer(b"keep these tokens")
    request = dict(
        root="main",
        path=str(helper.replica),
        incarnation=INCARNATION,
        revision=1,
        archive=archive,
        tokens=tokens,
    )
    helper.call("hydrate", **request)
    patch = helper.archive(
        "apply",
        [
            (regular("first", b"installed"), b"installed"),
            (regular("later", b"pending patch body"), b"pending patch body"),
        ],
        base=1,
    )
    interrupt_apply(
        helper,
        root="main",
        incarnation=INCARNATION,
        base=1,
        revision=2,
        archive=patch,
    )
    assert (helper.replica / "first").read_bytes() == b"installed"
    assert not (helper.replica / "later").exists()

    state = helper.home / "state"
    journal = state / "roots/main.json"
    record = json.loads(journal.read_bytes())
    assert record["pending"]["revision"] == 2
    pending_file = state / record["pending"]["stage"] / "1"
    committed_token = state / record["tokens"]["file"]
    orphan = state / "patch-orphan"
    orphan.mkdir()
    (orphan / "archive").write_bytes(b"abandoned stage")
    obsolete_token = state / "patch-obsolete-tokens"
    obsolete_token.write_bytes(b"obsolete token")

    helper.call("hydrate", error="pending_apply", **request)
    assert not orphan.exists()
    assert not obsolete_token.exists()
    assert pending_file.read_bytes() == b"pending patch body"
    assert committed_token.read_bytes() == b"keep these tokens"
