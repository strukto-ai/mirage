from dataclasses import dataclass

from mirage.commands.builtin.generic.archive.types import MemberKind
from mirage.types import PathSpec


@dataclass(frozen=True, slots=True)
class Member:
    """One entry the create pass decided to put in the archive.

    Choosing every member before writing any of them is what lets an
    exclusion prune a whole subtree and the ordering stay stable; the
    writer is then a straight loop with no policy left in it.

    Args:
        name (str): the archive member name, spelled as the operand was
            typed. A directory carries GNU's trailing slash.
        kind (MemberKind): file, dir, or link.
        path (PathSpec | None): where a file's bytes come from; None for
            a directory or a symlink, neither of which has content.
        target (str): a symlink's target, verbatim as stored; empty for
            every other kind.
        spelled (str): the path as the operand was typed, before the
            member-name strip: what a diagnostic about the member names
            (GNU reports ``/t/priv``, not ``t/priv``).
        size (int | None): rendered byte length, if known before reading.
        mtime (int | None): modification time, where the backend keeps one.
        mode (int | None): permission bits, where the backend keeps them.
    """

    name: str
    kind: MemberKind
    path: PathSpec | None = None
    target: str = ""
    spelled: str = ""
    size: int | None = None
    mtime: int | None = None
    mode: int | None = None


@dataclass(frozen=True, slots=True)
class Notice:
    """A line the create pass said, and where among the members it goes.

    Args:
        line (str): the stderr line, carrying its ``tar: `` prefix and no
            trailing newline.
        before (int): how many members the pass had planned when it said
            it; the writer says it before that member's name.
    """

    line: str
    before: int = 0


@dataclass(frozen=True, slots=True)
class CreateResult:
    """What one ``tar -c`` pass decided, before anything is written.

    Args:
        members (tuple[Member, ...]): the entries to write, in order.
        notices (tuple[Notice, ...]): stderr lines, in the order said.
        exit_code (int): 0, 1 when a name was gone by the time it was
            read, or 2 when one could not be read.
        write (bool): whether to write an archive at all. False for the
            two refusals GNU makes before reading anything (no operands,
            and a ``-C`` it cannot enter), which leave no file behind;
            an operand it merely failed to stat still writes the rest.
    """

    members: tuple[Member, ...]
    notices: tuple[Notice, ...]
    exit_code: int
    write: bool = True
