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

from typing import cast

from mirage.errors.fs import (
    dot_walk_error,
    eacces,
    eexist,
    einval,
    eisdir,
    eloop,
    enoent,
    enotdir,
    walk_refusal,
)
from mirage.errors.types import FsCondition
from mirage.policy.types import EntryGate
from mirage.rs.namespace import (
    Spelling,
    Subject,
    SubjectKind,
    WalkEvent,
    WalkEventRow,
    WalkOps,
    WalkRefusal,
)
from mirage.types import PathSpec
from mirage.workspace.dispatcher.constants import (
    COPY_OPS,
    DESTINATION_OPS,
    DIRECTORY_OPEN_OPS,
    ENTRY_CREATE_OPS,
    FILE_CREATE_OPS,
    HIDDEN_CREATE_OPS,
    NO_FOLLOW_OPS,
)


def judge(gate: EntryGate, *paths: PathSpec | None) -> None:
    """Ask a command's gate once about each distinct path an op reaches.

    Args:
        gate (EntryGate): the gate the command was admitted under.
        *paths (PathSpec | None): the spellings in the order the dispatcher
            met them; None (no rename destination) is skipped.
    """
    for virtual in dict.fromkeys(
        p.virtual for p in paths if isinstance(p, PathSpec)
    ):
        gate.check(virtual)


def _index_walk_ops() -> dict[str, int]:
    """Index each operation by all the path-walk rules it requires."""
    ops: dict[str, int] = {}
    for member, names in (
        (WalkOps.NO_FOLLOW, NO_FOLLOW_OPS),
        (WalkOps.HIDDEN_CREATE, HIDDEN_CREATE_OPS),
        (WalkOps.DESTINATION, DESTINATION_OPS),
        (WalkOps.COPY, COPY_OPS),
        (WalkOps.FILE_CREATE, FILE_CREATE_OPS),
        (WalkOps.ENTRY_CREATE, ENTRY_CREATE_OPS),
        (WalkOps.DIRECTORY_OPEN, DIRECTORY_OPEN_OPS),
    ):
        for name in names:
            ops[name] = ops.get(name, 0) | int(member)
    return ops


WALK_OPS = _index_walk_ops()


def spelling(path: PathSpec) -> Spelling:
    """A path's spellings as the walk reads them.

    Args:
        path (PathSpec): the path as the caller named it.
    """
    return (
        path.virtual,
        path.raw_path,
        path.dotted,
        path.walk_error is not None,
    )


def _refusal(code: int, subject: PathSpec | str) -> OSError:
    """The error a walk refusal raises.

    Args:
        code (int): the refusal, a ``WalkRefusal``.
        subject (PathSpec | str): what it names.
    """
    match WalkRefusal(code):
        case WalkRefusal.ENOENT:
            return enoent(subject)
        case WalkRefusal.EACCES:
            return eacces(subject)
        case WalkRefusal.EISDIR:
            return eisdir(subject)
        case WalkRefusal.ENOTDIR:
            return enotdir(subject)
        case WalkRefusal.EINVAL:
            return einval(subject)
        case WalkRefusal.EEXIST:
            return eexist(subject)
        case WalkRefusal.ELOOP:
            return eloop(subject)
        case WalkRefusal.DOT_ENOENT:
            return dot_walk_error(subject, FsCondition.ENOENT)
        case WalkRefusal.DOT_ENOTDIR:
            return dot_walk_error(subject, FsCondition.ENOTDIR)
        case WalkRefusal.WALK:
            return walk_refusal(cast(PathSpec, subject))


def _subject_of(
    subject: Subject, slots: dict[int, list[PathSpec]]
) -> PathSpec | str:
    """What a walk event names: an argument as typed, walked or followed,
    or a spelling of its own.

    Args:
        subject (Subject): the event's subject.
        slots (dict[int, list[PathSpec]]): each argument as typed, walked
            and followed so far.
    """
    kind, named = subject
    if kind == SubjectKind.TEXT:
        return cast(str, named)
    return slots[cast(int, named)][kind]


def apply_event(
    event: WalkEventRow,
    slots: dict[int, list[PathSpec]],
    gate: EntryGate | None,
) -> None:
    """Apply one walk event that names arguments: the gate's question, a
    refusal, or an argument's walked or followed spelling.

    Args:
        event (WalkEventRow): the event.
        slots (dict[int, list[PathSpec]]): each argument as typed, walked
            and followed so far, updated in place.
        gate (EntryGate | None): the running command's gate.
    """
    tag = event[0]
    if tag == WalkEvent.JUDGE:
        if gate is not None:
            subjects = cast(tuple[int, list[Subject]], event)[1]
            judge(
                gate,
                *(cast(PathSpec, _subject_of(s, slots)) for s in subjects),
            )
    elif tag == WalkEvent.REFUSE:
        code, subject = cast(tuple[int, int, Subject], event)[1:]
        raise _refusal(code, _subject_of(subject, slots))
    elif tag == WalkEvent.WALKED:
        which, text = cast(tuple[int, int, str], event)[1:]
        slot = slots[which]
        slot[1] = slot[2] = PathSpec.from_str_path(text)
    elif tag == WalkEvent.FOLLOWED:
        which, text = cast(tuple[int, int, str], event)[1:]
        slots[which][2] = PathSpec.from_str_path(text)
