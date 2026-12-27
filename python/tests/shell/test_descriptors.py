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

from mirage.io.types import materialize
from mirage.shell.console import Channel
from mirage.shell.constants import FD_BOTH, FD_CLOSE
from mirage.shell.descriptors import (
    Recorder,
    bad_descriptor_line,
    descriptor_of,
    named_descriptor,
    unsupported_descriptor,
)
from mirage.shell.helpers import get_redirects
from mirage.shell.parse import parse
from mirage.shell.types import Redirect, RedirectKind
from mirage.types import PathSpec


def _redirects(line: str) -> list[Redirect]:
    return get_redirects(parse(line).named_children[0])[1]


@pytest.mark.parametrize(
    "line,fd,target,kind",
    [
        ("echo x > f", 1, "f", RedirectKind.STDOUT),
        ("echo x 2> f", 2, "f", RedirectKind.STDERR),
        ("echo x 2>&1", 2, 1, RedirectKind.STDERR_TO_STDOUT),
        ("echo x >&2", 1, 2, RedirectKind.STDOUT),
        ("echo x >&-", 1, FD_CLOSE, RedirectKind.STDOUT),
        ("echo x 2>&-", 2, FD_CLOSE, RedirectKind.STDERR),
        ("echo x <&-", 0, FD_CLOSE, RedirectKind.STDIN),
        ("echo x <&0", 0, 0, RedirectKind.STDIN),
        ("echo x 3> f", 3, "f", RedirectKind.STDOUT),
        ("echo x 3< f", 3, "f", RedirectKind.STDIN),
        ("echo x <&3", 0, 3, RedirectKind.STDIN),
        ("echo x >&3", 1, 3, RedirectKind.STDOUT),
        ("echo x 2>&3", 2, 3, RedirectKind.STDERR),
        ("echo x 3>&1", 3, 1, RedirectKind.STDOUT),
        ("echo x 3>&-", 3, FD_CLOSE, RedirectKind.STDOUT),
        ("echo x &> f", FD_BOTH, "f", RedirectKind.STDOUT),
        ("echo x >& f", 1, "f", RedirectKind.DUP_OUTPUT),
    ],
)
def test_parser_keeps_the_descriptor_as_typed(line, fd, target, kind):
    (r,) = _redirects(line)
    assert (r.fd, r.target, r.kind) == (fd, target, kind)


def test_parser_append_and_clobber_flags():
    (r,) = _redirects("echo x >> f")
    assert r.append and not r.clobber
    (r,) = _redirects("echo x >| f")
    assert r.clobber and not r.append
    (r,) = _redirects("echo x &>> f")
    assert r.append and r.fd == FD_BOTH


@pytest.mark.parametrize(
    "line",
    [
        "echo x > f",
        "echo x 2>&1",
        "echo x >&-",
        "echo x <&-",
        "echo x &> f",
        "echo x >&2",
        "echo x 1>&1",
        "cat < f",
        "echo x 3> f",
        "echo x 3< f",
        "echo x <&3",
        "echo x >&3",
        "echo x 2>&3",
        "echo x 3>&1",
        "echo x 3>&-",
        "echo x > f 4>&1",
    ],
)
def test_descriptors_are_supported(line):
    assert unsupported_descriptor(_redirects(line)) is None
    assert bad_descriptor_line(3) == b"bash: 3: Bad file descriptor\n"


@pytest.mark.parametrize(
    ("path", "fd"),
    [
        ("/dev/stdin", 0),
        ("/dev/stdout", 1),
        ("/dev/stderr", 2),
        ("/dev/fd/0", 0),
        ("/dev/fd/2", 2),
        ("/dev/fd/3", 3),
        ("/dev/fd/9", None),
        ("/dev/fd/x", None),
        ("/dev/fd/", None),
        ("/dev/null", None),
        ("/proc/self/fd/2", 2),
        ("/proc/self/fd/9", None),
        ("/proc/1/fd/2", None),
    ],
)
def test_a_path_names_a_descriptor_past_two_only_while_it_is_open(path, fd):
    assert descriptor_of(path, lambda n: n == 3) == fd


def test_a_redirect_onto_a_descriptor_s_path_duplicates_it():
    assert named_descriptor(
        Redirect(fd=1, target=PathSpec.from_str_path("/dev/stderr")),
        lambda n: False,
    ) == (Redirect(fd=1, target=2, kind=RedirectKind.DUP_OUTPUT),)
    assert named_descriptor(
        Redirect(fd=FD_BOTH, target="/dev/stdout"), lambda n: False
    ) == (
        Redirect(fd=1, target=1, kind=RedirectKind.DUP_OUTPUT),
        Redirect(fd=2, target=1, kind=RedirectKind.DUP_OUTPUT),
    )
    assert named_descriptor(
        Redirect(fd=0, target="/dev/fd/3", kind=RedirectKind.STDIN),
        lambda n: True,
    ) == (Redirect(fd=0, target=3, kind=RedirectKind.DUP_INPUT),)
    assert named_descriptor(
        Redirect(fd=0, target="/dev/fd/0", kind=RedirectKind.STDIN),
        lambda n: True,
    ) == (Redirect(fd=0, target=0, kind=RedirectKind.DUP_INPUT),)
    assert (
        named_descriptor(Redirect(fd=1, target="/tmp/f"), lambda n: True)
        is None
    )


@pytest.mark.asyncio
async def test_a_recorder_forgets_one_channel_and_records_on():
    recorder = Recorder()
    await recorder.emit(Channel.STDERR, b"a")
    await recorder.emit(Channel.STDOUT, b"lost")
    assert recorder.drop(Channel.STDOUT)
    assert not recorder.drop(Channel.STDOUT)
    await recorder.emit(Channel.STDERR, b"bc")
    taken = await recorder.take()
    assert {key for key, _ in taken} == {Channel.STDERR}
    assert b"".join([await materialize(data) for _, data in taken]) == b"abc"
