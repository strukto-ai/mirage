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

from typing import Protocol

from mirage.io.types import ByteSource
from mirage.machine.sync.guest_helper import GuestChannelLost
from mirage.machine.sync.supervisor import GuestInstall, guest_args
from mirage.runtime.types import RunAnswer
from mirage.utils.quote import single_quote

# The archive format revision the host's codec speaks.
GUEST_MSYNC = 1

# Prints the path of the machine's ``mirage-fuse`` that speaks this host's
# sync archives, Mirage's folder in its home first and then its PATH, and
# the guest's home on the next line; prints nothing, and fails, without one.
GUEST_FIND = (
    'f=; for c in "${HOME:-/root}/.mirage/bin/mirage-fuse" '
    '"$(command -v mirage-fuse 2>/dev/null)"; do '
    'case "$("$c" sync --version 2>/dev/null)" in '
    f'(*" msync {GUEST_MSYNC}") f=$c; break;; esac; done; '
    '[ -n "$f" ] && printf "%s\\n%s\\n" "$f" "${HOME:-/root}/.mirage/sync"'
)

# Writes its input as Mirage's ``mirage-fuse`` in the machine's home, whole
# or not at all.
_GUEST_INSTALL = (
    'd="${HOME:-/root}/.mirage/bin"; mkdir -p "$d" && '
    'cat >"$d/.mirage-fuse.$$" && chmod 755 "$d/.mirage-fuse.$$" && '
    'mv -f "$d/.mirage-fuse.$$" "$d/mirage-fuse"'
)


class RawExec(Protocol):
    """The calls a guest makes on its machine: Mirage's own lines,
    outside any run queue."""

    async def exec_line(
        self,
        line: str,
        stdin: ByteSource | None,
        env: dict[str, str],
        cwd: str,
        *,
        bounded: bool = False,
    ) -> RunAnswer: ...


async def locate_guest(machine: RawExec) -> GuestInstall | None:
    """Where the machine's guest is, asked once a machine is reached;
    None when the machine has no ``mirage-fuse`` that speaks this host's
    archives.

    Args:
        machine (RawExec): the machine's raw exec path.
    """
    answer = await machine.exec_line(GUEST_FIND, None, {}, "/")
    found = answer.stdout.decode().split("\n")
    if answer.exit_code != 0 or len(found) < 2 or not found[0]:
        return None
    return GuestInstall(fuse=found[0], home=found[1])


async def install_guest(machine: RawExec, binary: bytes) -> None:
    """Put ``binary`` on the machine as Mirage's ``mirage-fuse``, where
    ``locate_guest`` looks first: for a build no release carries yet.

    Args:
        machine (RawExec): the machine's raw exec path.
        binary (bytes): the build for the machine's system.
    """
    answer = await machine.exec_line(_GUEST_INSTALL, binary, {}, "/")
    if answer.exit_code != 0:
        raise RuntimeError(
            f"mirage-fuse install failed: {answer.stderr.decode()}"
        )


class MachineGuestTransport:
    """The guest of one machine reached through the machine's own exec:
    each control request is one ``mirage-fuse sync once``, and each
    transfer part one line that writes or reads it under the guest's
    home. Every call is one of Mirage's own lines, so it never waits on a
    run."""

    def __init__(self, machine: RawExec, install: GuestInstall) -> None:
        self._machine = machine
        self._install = install

    async def exchange(self, line: str) -> str:
        words = [
            self._install.fuse,
            "sync",
            "once",
            *guest_args(self._install),
        ]
        try:
            answer = await self._machine.exec_line(
                " ".join(single_quote(word) for word in words),
                line.encode(),
                {},
                "/",
            )
        except Exception as exc:
            raise GuestChannelLost("the guest control line failed") from exc
        reply = answer.stdout.decode()
        if (
            answer.exit_code != 0
            or not reply.endswith("\n")
            or reply.find("\n") != len(reply) - 1
        ):
            raise GuestChannelLost(
                f"the guest gave no reply (status {answer.exit_code}): "
                f"{answer.stderr.decode()}",
                status=answer.exit_code,
            )
        return reply

    async def upload(self, id: str, part: int, data: bytes) -> None:
        folder = single_quote(f"{self._install.home}/transfers/{id}")
        line = (
            f'd={folder}; mkdir -p "$d" && cat >"$d/.{part}.$$" && '
            f'mv -f "$d/.{part}.$$" "$d/{part}"'
        )
        answer = await self._machine.exec_line(line, data, {}, "/")
        if answer.exit_code != 0:
            raise GuestChannelLost(
                f"transfer part upload failed: {answer.stderr.decode()}"
            )

    async def download(self, id: str, part: int) -> bytes:
        path = single_quote(f"{self._install.home}/transfers/{id}/{part}")
        answer = await self._machine.exec_line(f"cat {path}", None, {}, "/")
        if answer.exit_code != 0:
            raise GuestChannelLost(
                f"transfer part download failed: {answer.stderr.decode()}"
            )
        return answer.stdout
