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

import errno
import gc

import pytest

from mirage.core.disk.errors import disk_errors, disk_walk_error
from mirage.errors.constants import ERRNO_ARMS, FS_ERRORS, OPERAND_CONDITIONS
from mirage.errors.fs import fs_error, fs_strerror
from mirage.errors.types import FsCondition


def test_disk_errors_passes_success_through():
    with disk_errors("/data/a.txt"):
        value = 1
    assert value == 1


def test_disk_errors_replaces_the_host_path_with_the_virtual_one():
    with pytest.raises(NotADirectoryError) as caught:
        with disk_errors("/data/plain/x.txt"):
            raise NotADirectoryError(
                errno.ENOTDIR,
                "Not a directory",
                "/private/var/folders/tmpabc/plain/x.txt",
            )
    assert caught.value.filename == "/data/plain/x.txt"
    assert "/private/var" not in str(caught.value)


def test_disk_errors_preserves_the_type_and_errno():
    with pytest.raises(FileExistsError) as caught:
        with disk_errors("/data/a.txt"):
            raise FileExistsError(errno.EEXIST, "File exists", "/real/a.txt")
    assert caught.value.errno == errno.EEXIST
    assert fs_strerror(caught.value) == "File exists"


@pytest.mark.parametrize(
    ("number", "condition"),
    [
        pytest.param(number, condition, id=condition.name)
        for number, condition in ERRNO_ARMS.items()
        if condition in OPERAND_CONDITIONS - {FsCondition.EPIPE}
    ],
)
def test_a_host_error_is_raised_as_its_conditions_class(number, condition):
    # The kernel's EBUSY and EROFS are plain OSErrors, at which a command
    # would end instead of going on with its next operand.
    with pytest.raises(FS_ERRORS) as caught:
        with disk_errors("/data/a"):
            raise OSError(number, "the kernel's words", "/host/a")
    raised = caught.value
    assert type(raised) is type(fs_error("/data/a", condition))
    assert (raised.errno, raised.strerror, raised.filename) == (
        number,
        "the kernel's words",
        "/data/a",
    )


def test_disk_errors_leaves_non_os_errors_alone():
    with pytest.raises(ValueError, match="boom"):
        with disk_errors("/data/a.txt"):
            raise ValueError("boom")


def test_a_restamped_error_is_freed_without_the_collector(tmp_path):
    gc.collect()
    gc.set_debug(gc.DEBUG_SAVEALL)
    try:
        try:
            with disk_errors("/data/nope.txt"):
                (tmp_path / "nope.txt").stat()
        except FileNotFoundError:
            pass
        gc.collect()
        assert [e for e in gc.garbage if isinstance(e, OSError)] == []
    finally:
        gc.set_debug(0)
        gc.garbage.clear()


@pytest.mark.parametrize(
    ("host", "named", "virtual", "said"),
    [
        ("/host/d", "/host/d/e/f", "/data/d", "/data/d/e/f"),
        ("/host/d/x/y/z", "/host/d/x", "/data/d/x/y/z", "/data/d/x"),
        ("/host/d", "/host/d", "/data/d", "/data/d"),
        ("/host/d", "/elsewhere/f", "/data/d", "/data/d"),
        ("/host/d", None, "/data/d", "/data/d"),
    ],
)
def test_a_walk_error_names_its_entry_by_the_virtual_path(
    host, named, virtual, said
):
    # rmtree names an entry inside the tree, makedirs a parent above the
    # path it was given; anything else keeps the operand.
    raw = PermissionError(errno.EACCES, "Permission denied", named)
    out = disk_walk_error(raw, host, virtual)
    assert (type(out), out.errno, out.filename) == (
        PermissionError,
        errno.EACCES,
        said,
    )
    assert "/host" not in str(out)
