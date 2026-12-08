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

from enum import IntEnum, IntFlag
from typing import TypeAlias

from mirage._rs import Namespace

NodeRow: TypeAlias = tuple[
    str | None,
    float | None,
    int | None,
    int | str | None,
    int | str | None,
    str | None,
    float | None,
    list[tuple[str, bytes]],
]
Changed: TypeAlias = tuple[bool, NodeRow | None]
# A path operand's spellings for the walk: the path it rides, as typed,
# absolute with its dots kept, and whether the classifier refused it.
Spelling: TypeAlias = tuple[str, str, str | None, bool]
# What a refusal or a gate names: a kind and an argument, or a spelling.
Subject: TypeAlias = tuple[int, int] | tuple[int, str]
WalkEventRow: TypeAlias = (
    tuple[int]
    | tuple[int, str, int]
    | tuple[int, list[Subject]]
    | tuple[int, int, Subject]
    | tuple[int, int, str]
)


class WalkOps(IntFlag):
    """The dispatcher's op sets an op's name belongs to, as the walk reads
    them."""

    NO_FOLLOW = 1
    HIDDEN_CREATE = 2
    DESTINATION = 4
    COPY = 8
    FILE_CREATE = 16
    ENTRY_CREATE = 32
    DIRECTORY_OPEN = 64


class WalkEvent(IntEnum):
    """What the host does next, in the order the walk found it."""

    PROBE = 0
    JUDGE = 1
    REFUSE = 2
    WALKED = 3
    KEEP_FOLLOWING = 4
    NO_FOLLOW = 5
    FOLLOW = 7
    FOLLOW_LATER = 8
    FOLLOWED = 9
    OPERANDS = 10


class WalkRefusal(IntEnum):
    """The error a refusal raises."""

    ENOENT = 0
    EACCES = 1
    EISDIR = 2
    ENOTDIR = 3
    EINVAL = 4
    EEXIST = 5
    ELOOP = 6
    DOT_ENOENT = 7
    DOT_ENOTDIR = 8
    WALK = 9


class SubjectKind(IntEnum):
    """How a subject names an argument: as typed, as walked, as followed,
    or by a spelling of its own."""

    TYPED = 0
    WALKED = 1
    FOLLOWED = 2
    TEXT = 3


# The argument a subject or a walked spelling is about; an operand by its
# position from zero.
WHICH_PATH = -1
WHICH_DST = -2

__all__ = [
    "WHICH_DST",
    "WHICH_PATH",
    "Changed",
    "Namespace",
    "NodeRow",
    "Spelling",
    "Subject",
    "SubjectKind",
    "WalkEvent",
    "WalkEventRow",
    "WalkOps",
    "WalkRefusal",
]
