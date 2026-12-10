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
from typing import Any, TypeAlias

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

# What the namespace sets on a stat row, as the keywords the row is
# replaced with: the device, and only the other fields it sets, the
# modified time as epoch seconds for the host to write as its stamp.
StatFields: TypeAlias = dict[str, Any]
# A store's stat row as the namespace's answer reads it: whether it is a
# directory, whether it names itself "/" (a mount root), whether it carries
# a modified time, and its link count.
HeldRow: TypeAlias = tuple[bool, bool, bool, int | None]
# How the dispatcher answers a stat: a StatAnswer, then the names to ask
# the store about (CHECK), the fields (MADE, ROW), or nothing (MISSING).
StatAnswerRow: TypeAlias = tuple[int, list[str] | StatFields | None]
# A row of a subtree read as the namespace's answer reads it: its path
# below the directory, whether it carries a modified time, its link count.
TreeEntry: TypeAlias = tuple[str, bool, int | None]


class StatAnswer(IntEnum):
    """How the dispatcher answers a stat its store answered: the miss
    stands, ask the store about names below the path, a directory the
    namespace makes, or the row with the namespace's fields."""

    MISSING = 0
    CHECK = 1
    MADE = 2
    ROW = 3


class Checked(IntEnum):
    """What a store holds at a folder the namespace adds to a directory."""

    MISSING = 0
    DIRECTORY = 1
    OTHER = 2
    UNCHECKED = 3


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
    "Checked",
    "HeldRow",
    "Namespace",
    "NodeRow",
    "Spelling",
    "StatAnswer",
    "StatAnswerRow",
    "StatFields",
    "Subject",
    "SubjectKind",
    "TreeEntry",
    "WalkEvent",
    "WalkEventRow",
    "WalkOps",
    "WalkRefusal",
]
