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

from mirage.execution.machine.types import FindingState
from mirage.execution.types import MachineName
from mirage.machine.constants import MIRAGE_FUSE_VERSION
from mirage.machine.doctor import doctor_findings, doctor_rows
from mirage.mount.constants import FSPROTO_VERSION

BOX = MachineName.parse("docker:box")


def said(**rows: str) -> str:
    base = {
        "system": "Linux",
        "sudo": "root",
        "fuse": "no",
        "fusermount": "no",
        "sshfs": "no",
        "mirage-fuse": "no",
        "uv": "no",
        "npm": "no",
        "curl": "no",
        "wget": "no",
        "packages": "apt-get",
        "macfuse": "no",
        "cgroup": "ro",
    }
    base.update({key.replace("_", "-"): value for key, value in rows.items()})
    return "".join(f"D {key} {value}\n" for key, value in base.items())


def shown(found):
    return [(f.check, f.state, f.fix) for f in found]


# A message a provider mixed into the line's output is no row of it.
def test_the_doctor_s_rows_leave_out_what_is_no_row():
    text = "sudo: unable to resolve host box\nD sudo yes\nD packages \n"
    assert doctor_rows(text) == {"sudo": "yes", "packages": ""}


# A default container as root: sshfs, and the fusermount it brings, come
# with apt-get at the first mount; the FUSE device is the image's to give,
# and a read-only cgroup tree leaves a stop to the /proc scan.
def test_a_default_container_serves_over_ssh_once_given_the_device():
    found = doctor_findings(BOX, said(), "ssh")
    assert shown(found) == [
        ("sshfs", FindingState.MISSING, None),
        (
            "/dev/fuse",
            FindingState.MISSING,
            "give the machine /dev/fuse (docker run --device /dev/fuse)",
        ),
        ("fusermount", FindingState.MISSING, None),
        ("cgroup", FindingState.MISSING, None),
    ]
    assert found[0].detail == "installed with apt-get at the first mount"
    assert (
        found[-1].detail
        == "the cgroup tree is read-only, so a stop scans /proc"
    )


# Without root or sudo, or without a package manager, sshfs is the image's
# to hold.
@pytest.mark.parametrize("rows", [{"sudo": "no"}, {"packages": ""}])
def test_sshfs_mirage_cannot_install_names_the_image_s_fix(rows):
    found = doctor_findings(BOX, said(fuse="yes", **rows), "ssh")
    assert shown(found)[:3] == [
        (
            "sshfs",
            FindingState.MISSING,
            "apt-get update && apt-get install sshfs",
        ),
        ("/dev/fuse", FindingState.OK, None),
        ("fusermount", FindingState.MISSING, "apt-get install fuse3"),
    ]


# mirage-fuse comes with uv, npm, curl or wget at the first mount; with none,
# the fix names this release's, so the two hosts speak one fsproto.
@pytest.mark.parametrize("tool", ["uv", "npm", "curl", "wget"])
def test_mirage_fuse_is_installed_with(tool):
    found = doctor_findings(BOX, said(**{tool: f"/usr/bin/{tool}"}), "mirage")
    assert (found[0].state, found[0].detail, found[0].fix) == (
        FindingState.MISSING,
        f"installed with {tool} at the first mount",
        None,
    )


def test_mirage_fuse_is_named_at_this_release_where_it_cannot_install():
    bare = doctor_findings(BOX, said(), "mirage")
    assert (bare[0].check, bare[0].fix) == (
        "mirage-fuse",
        f"uv tool install mirage-fuse=={MIRAGE_FUSE_VERSION}",
    )
    held = doctor_findings(
        BOX, said(mirage_fuse="/root/.mirage/bin/mirage-fuse"), "mirage"
    )
    assert (held[0].state, held[0].detail) == (
        FindingState.OK,
        f"fsproto {FSPROTO_VERSION}: /root/.mirage/bin/mirage-fuse",
    )


# A privileged container that holds every tool: each check is ok, and its
# runs join a cgroup of their own. Under ``both`` the host serves what it
# serves through mirage-fuse, so sshfs is not asked for.
def test_a_machine_with_every_tool_is_ok_for_both_mount_types():
    found = doctor_findings(
        BOX,
        said(
            fuse="yes",
            fusermount="/usr/bin/fusermount3",
            mirage_fuse="/usr/local/bin/mirage-fuse",
            cgroup="rw",
        ),
        "both",
    )
    assert [(f.check, f.state) for f in found] == [
        ("mirage-fuse", FindingState.OK),
        ("/dev/fuse", FindingState.OK),
        ("fusermount", FindingState.OK),
        ("cgroup", FindingState.OK),
    ]


# A machine the workspace is not served into is asked only of its cgroup;
# a writable tree still takes root or sudo to join.
@pytest.mark.parametrize(
    ("rows", "detail"),
    [
        (
            {"cgroup": "rw", "sudo": "no"},
            "joining one takes root or sudo without a password, so a stop scans /proc",
        ),
        ({"cgroup": ""}, "no cgroup v2 tree, so a stop scans /proc"),
    ],
)
def test_an_unserved_machine_is_asked_only_of_its_cgroup(rows, detail):
    for mount_type in (None, "own"):
        found = doctor_findings(BOX, said(**rows), mount_type)
        assert [(f.check, f.state, f.detail) for f in found] == [
            ("cgroup", FindingState.MISSING, detail)
        ]


# A Mac mounts through macFUSE and has no cgroups to ask of.
def test_a_mac_is_asked_for_macfuse_and_not_for_cgroups():
    missing = doctor_findings(BOX, said(system="Darwin", uv="uv"), "mirage")
    assert shown(missing) == [
        ("mirage-fuse", FindingState.MISSING, None),
        ("macFUSE", FindingState.MISSING, "brew install --cask macfuse"),
    ]
    held = doctor_findings(
        BOX,
        said(
            system="Darwin",
            macfuse="yes",
            mirage_fuse="/opt/homebrew/bin/mirage-fuse",
        ),
        "mirage",
    )
    assert [(f.check, f.state) for f in held] == [
        ("mirage-fuse", FindingState.OK),
        ("macFUSE", FindingState.OK),
    ]


# A Mac refuses mount_type ssh whatever it holds, sshfs included: the
# doctor says to take mirage, and checks what that needs.
def test_a_mac_under_ssh_is_told_to_take_mirage():
    found = doctor_findings(
        BOX,
        said(system="Darwin", macfuse="yes", sshfs="/opt/homebrew/bin/sshfs"),
        "ssh",
    )
    assert shown(found) == [
        (
            "mount_type",
            FindingState.FAILED,
            "set mount_type: mirage for this machine",
        ),
        (
            "mirage-fuse",
            FindingState.MISSING,
            f"uv tool install mirage-fuse=={MIRAGE_FUSE_VERSION}",
        ),
        ("macFUSE", FindingState.OK, None),
    ]
    assert found[0].detail == (
        "mount_type ssh needs a Linux machine; a Mac takes mount_type mirage"
    )
