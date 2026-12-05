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

from mirage.execution.machine.types import FindingState, MachineFinding
from mirage.execution.types import MachineName
from mirage.machine.constants import (
    DOCTOR_MARK,
    FUSE_DEVICE_FIX,
    FUSERMOUNT_FIX,
    MACFUSE_FIX,
    MIRAGE_FUSE_FIX,
    SSH_ON_MAC,
    SSH_ON_MAC_FIX,
    SSHFS_FIX,
)
from mirage.machine.types import MountType
from mirage.mount.constants import FSPROTO_VERSION


def doctor_rows(said: str) -> dict[str, str]:
    """The doctor's line's rows (``DOCTOR_LINE``), by key; a line that
    is no row of its, such as a message a provider mixed in, is left out.

    Args:
        said (str): what the line printed.
    """
    rows: dict[str, str] = {}
    for line in said.splitlines():
        mark, _, rest = line.partition(" ")
        if mark != DOCTOR_MARK or not rest:
            continue
        key, _, value = rest.partition(" ")
        rows[key] = value.strip()
    return rows


def _present(value: str | None) -> bool:
    """Whether a row names a tool: a path, not ``no`` or nothing.

    Args:
        value (str | None): the row's value, None for no row.
    """
    return value not in (None, "", "no")


def doctor_findings(
    name: MachineName, said: str, mount_type: MountType | None
) -> list[MachineFinding]:
    """What the doctor's line says of a machine it reached: what serving
    the workspace there needs, by its ``mount_type``, then whether its
    runs can join a cgroup of their own.

    A tool Mirage installs at the first mount (sshfs, and the fusermount
    it brings, through a package manager with root or sudo; mirage-fuse
    with uv, npm, or tar with curl or wget) is missing with no fix; one it
    cannot install names how to put it in the image. The host serves through sshfs under
    ``ssh`` and through mirage-fuse under ``mirage`` and ``both``; a Mac
    refuses ``ssh`` outright, so it is told to take ``mirage``, and what
    that needs is checked instead.

    Args:
        name (MachineName): the machine.
        said (str): what the doctor's line printed there.
        mount_type (MountType | None): how the workspace is served there;
            None or ``own`` for not at all.
    """
    rows = doctor_rows(said)
    darwin = rows.get("system") == "Darwin"
    privileged = rows.get("sudo") in ("root", "yes")
    serves = {
        "ssh": ("sshfs",),
        "mirage": ("mirage-fuse",),
        "both": ("mirage-fuse",),
    }.get(mount_type or "own", ())
    found: list[MachineFinding] = []

    def finding(
        check: str, state: FindingState, detail: str, fix: str | None = None
    ) -> None:
        found.append(MachineFinding(name, check, state, detail, fix))

    if darwin and mount_type == "ssh":
        finding("mount_type", FindingState.FAILED, SSH_ON_MAC, SSH_ON_MAC_FIX)
        serves = ("mirage-fuse",)

    packages = rows.get("packages", "")
    installs_sshfs = (
        "sshfs" in serves
        and not _present(rows.get("sshfs"))
        and privileged
        and bool(packages)
        and not darwin
    )
    if "sshfs" in serves:
        sshfs = rows.get("sshfs", "no")
        if _present(sshfs):
            finding("sshfs", FindingState.OK, sshfs)
        elif installs_sshfs:
            finding(
                "sshfs",
                FindingState.MISSING,
                f"installed with {packages} at the first mount",
            )
        else:
            finding(
                "sshfs",
                FindingState.MISSING,
                "Mirage cannot install it here: that takes root or sudo "
                "without a password, and apt-get, apk, dnf or yum",
                SSHFS_FIX,
            )
    if "mirage-fuse" in serves:
        fuse = rows.get("mirage-fuse", "no")
        installer = next(
            (
                t
                for t in ("uv", "npm", "curl", "wget")
                if _present(rows.get(t))
            ),
            None,
        )
        if _present(fuse):
            finding(
                "mirage-fuse",
                FindingState.OK,
                f"fsproto {FSPROTO_VERSION}: {fuse}",
            )
        elif installer is not None:
            finding(
                "mirage-fuse",
                FindingState.MISSING,
                f"installed with {installer} at the first mount",
            )
        else:
            finding(
                "mirage-fuse",
                FindingState.MISSING,
                f"none speaking fsproto {FSPROTO_VERSION}, and no uv, npm, "
                "or tar with curl or wget to install one",
                MIRAGE_FUSE_FIX,
            )
    if serves and darwin:
        if rows.get("macfuse") == "yes":
            finding("macFUSE", FindingState.OK, "installed")
        else:
            finding(
                "macFUSE",
                FindingState.MISSING,
                "a mount on a Mac takes macFUSE",
                MACFUSE_FIX,
            )
    elif serves:
        if rows.get("fuse") == "yes":
            finding("/dev/fuse", FindingState.OK, "present")
        else:
            finding(
                "/dev/fuse",
                FindingState.MISSING,
                "a FUSE mount takes the device",
                FUSE_DEVICE_FIX,
            )
        fusermount = rows.get("fusermount", "no")
        if _present(fusermount):
            finding("fusermount", FindingState.OK, fusermount)
        elif installs_sshfs:
            finding(
                "fusermount",
                FindingState.MISSING,
                "installed with sshfs at the first mount",
            )
        else:
            finding(
                "fusermount",
                FindingState.MISSING,
                "a FUSE mount is unmounted with it",
                FUSERMOUNT_FIX,
            )
    if darwin:
        return found
    cgroup = rows.get("cgroup", "")
    if cgroup == "rw" and privileged:
        finding(
            "cgroup", FindingState.OK, "each run joins a cgroup of its own"
        )
    elif cgroup == "rw":
        finding(
            "cgroup",
            FindingState.MISSING,
            "joining one takes root or sudo without a password, so a stop "
            "scans /proc",
        )
    elif cgroup == "ro":
        finding(
            "cgroup",
            FindingState.MISSING,
            "the cgroup tree is read-only, so a stop scans /proc",
        )
    else:
        finding(
            "cgroup",
            FindingState.MISSING,
            "no cgroup v2 tree, so a stop scans /proc",
        )
    return found
