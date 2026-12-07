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
import select
import subprocess
import sys
import time
from collections.abc import Iterator
from pathlib import Path

import pytest

from mirage.machine.constants import SYNC_PART_BYTES, SYNC_TRANSFERS

GUEST = (
    Path(__file__).resolve().parents[2] / "mirage/machine/sync/guest.py.txt"
)
CORPUS = Path(__file__).with_name("sync_archive")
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


def read_frame(child: subprocess.Popen[bytes], buffer: bytearray) -> bytes:
    assert child.stdout is not None
    deadline = time.monotonic() + 10
    end = buffer.find(b"\n")
    while end == -1:
        remaining = deadline - time.monotonic()
        assert (
            remaining > 0
            and select.select([child.stdout], [], [], remaining)[0]
        ), "timed out waiting for a complete helper reply"
        chunk = os.read(child.stdout.fileno(), 65_536)
        assert chunk, (
            f"helper closed stdout before completing a reply (exit {child.poll()})"
        )
        buffer.extend(chunk)
        end = buffer.find(b"\n")
    line = bytes(buffer[: end + 1])
    del buffer[: end + 1]
    return line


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
        self.transfer_number = 0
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

    def start(self, *args: str) -> None:
        self.child = subprocess.Popen(
            [*self.argv("serve"), *args],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
        )
        self.output = bytearray()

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

    def frame(self) -> bytes:
        return read_frame(self.child, self.output)

    def reply(self) -> dict:
        return json.loads(self.frame())

    def once(
        self, hook: str, op: str, **fields
    ) -> subprocess.CompletedProcess[bytes]:
        argv = self.argv("once")
        code = f"""
import runpy
import sys

sys.argv = sys.argv[1:]
guest = runpy.run_path(sys.argv[0])
{hook}
guest["main"]()
"""
        request = {"v": 1, "id": "hook", "op": op, **fields}
        return subprocess.run(
            [*argv[:2], "-c", code, *argv[2:]],
            input=json.dumps(request).encode() + b"\n",
            capture_output=True,
            timeout=10,
            check=False,
        )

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
        self.transfer_number += 1
        transfer_id = f"upload-{self.transfer_number}"
        directory = self.home / SYNC_TRANSFERS / transfer_id
        directory.mkdir(parents=True)
        offsets = range(0, len(data), SYNC_PART_BYTES)
        for part, offset in enumerate(offsets):
            (directory / str(part)).write_bytes(
                data[offset : offset + SYNC_PART_BYTES]
            )
        return dict(
            id=transfer_id,
            parts=len(offsets),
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
