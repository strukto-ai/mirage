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

import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace
from typing import Protocol, cast

from dulwich.objects import Commit

from mirage.commands.cli.builtin.git.constants import (
    BOUNDARY_MARK,
    RIGHT_MARK,
    TEMPLATE_KINDS,
)
from mirage.commands.cli.builtin.git.dates import show_date
from mirage.commands.cli.builtin.git.errors import (
    BadPrettyError,
    UnsupportedPrettyError,
)
from mirage.commands.cli.builtin.git.mailmap import mapped_identity
from mirage.commands.cli.builtin.git.types import (
    DateKind,
    DateMode,
    Decoration,
    MailmapEntry,
)
from mirage.commands.spec.types import FlagValue
from mirage.shell.bytes import byte_char, decode_text, encode_text

SHORT_SHA = 7
FULL_SHA = 40
ABBREV_FLOOR = 4
INDENT = "    "
DEFAULT_DATE = DateMode()
RAW_DATE = DateMode(kind=DateKind.RAW)

# The ident date placeholders that name a style of their own, whatever
# --date says: %ad alone follows it.
FIXED_DATE_KINDS = {
    "D": DateKind.RFC2822,
    "r": DateKind.RELATIVE,
    "t": DateKind.UNIX,
    "i": DateKind.ISO8601,
    "I": DateKind.ISO8601_STRICT,
    "h": DateKind.HUMAN,
    "s": DateKind.SHORT,
}

# The presets this build renders, and the real git presets it refuses
# by name rather than calling invalid.
PRESET_KINDS = ("oneline", "short", "medium", "full", "fuller", "raw")
UNSUPPORTED_PRESETS = ("email", "mboxrd")
HEX_DIGITS = "0123456789abcdefABCDEF"

# A color, which prints nothing: no output here is a terminal's.
COLOR = re.compile(r"%C(red|green|blue|reset|\([^)]*\))")
OPEN_COLOR = "%C("
# What a reflog's format prints without the commit an entry names.
ENTRY_PLACEHOLDER = re.compile(
    rf"%([Hhn%dDm]|g[dDsnNeE]|x[0-9a-fA-F]{{2}})|{COLOR.pattern}"
)

Decorations = dict[bytes, list[str]]


@dataclass(frozen=True, slots=True)
class LogFormat:
    """The parsed value of ``--pretty``/``--format``.

    Args:
        kind (str): a preset name, or ``format``/``tformat`` for a
            placeholder template. ``format`` separates entries with a
            newline; ``tformat`` terminates each entry with one, and is
            what a bare ``%`` string means.
        template (str | None): the placeholder string, None for presets.
    """

    kind: str
    template: str | None = None


MEDIUM = LogFormat(kind="medium")


@dataclass(frozen=True, slots=True)
class ReflogEntry:
    """One move of a ref, as a log prints it beside its commit.

    Args:
        oid (bytes): the id the ref moved to.
        when (int): the epoch second it did.
        who (str): who moved it, ``Name <email>``.
        message (str): why.
        selector (str): the entry as the line names its ref, ``main@{0}``.
        short (str): the same with the ref's name shortened.
    """

    oid: bytes
    when: int
    who: str
    message: str
    selector: str
    short: str


class CommitDisplay(Protocol):
    """What ``log`` and ``show`` both read off their flags to present a
    commit.

    Args:
        pretty (LogFormat): how the commit renders.
        abbrev_commit (bool): print an abbreviated id, which
            ``--abbrev-commit`` asks for, ``--oneline`` implies and
            ``--pretty=oneline`` alone does not.
        date (DateMode): how dates render.
        mailmap (tuple[MailmapEntry, ...]): the worktree ``.mailmap``.
        use_mailmap (bool): map the header identities.
        decorate (Decoration): how the commit is labelled with its refs.
        left_right (bool): print each commit's mark before its id.
    """

    @property
    def pretty(self) -> LogFormat: ...

    @property
    def abbrev_commit(self) -> bool: ...

    @property
    def date(self) -> DateMode: ...

    @property
    def mailmap(self) -> tuple[MailmapEntry, ...]: ...

    @property
    def use_mailmap(self) -> bool: ...

    @property
    def decorate(self) -> Decoration: ...

    @property
    def left_right(self) -> bool: ...


def parse_pretty(value: str, dated: bool = False) -> LogFormat:
    """Read a --pretty/--format value the way git reads it.

    Args:
        value (str): the flag's value as spelled.
        dated (bool): an explicit date style overrides the reference preset.

    Raises:
        UnsupportedPrettyError: a real git preset this build lacks.
        BadPrettyError: a name git itself would refuse.
    """
    if value.startswith("format:"):
        return LogFormat(kind="format", template=value[len("format:") :])
    if value.startswith("tformat:"):
        return LogFormat(kind="tformat", template=value[len("tformat:") :])
    # A bare % string is tformat; so is the empty string, which renders
    # every commit as nothing and therefore prints nothing at all.
    if "%" in value or value == "":
        return LogFormat(kind="tformat", template=value)
    if value == "reference":
        return LogFormat(
            "tformat", "%h (%s, %ad)" if dated else "%h (%s, %as)"
        )
    if value in PRESET_KINDS:
        return LogFormat(kind=value)
    if value in UNSUPPORTED_PRESETS:
        raise UnsupportedPrettyError(value)
    raise BadPrettyError(value)


def reads_commit(fmt: LogFormat) -> bool:
    """Whether a reflog in this format prints anything a commit holds, past
    its id and the labels on it.

    Args:
        fmt (LogFormat): the parsed format.
    """
    if fmt.template is None:
        return fmt.kind != "oneline"
    # A color past the last closing parenthesis has none to end at.
    closed = fmt.template.rfind(")") + 1
    if OPEN_COLOR in fmt.template[closed:]:
        return True
    return "%" in ENTRY_PLACEHOLDER.sub("", fmt.template)


def needs_decorations(fmt: LogFormat) -> bool:
    """Whether rendering this format has to know the refs.

    Only ``%d``/``%D`` read them; git turns decorations off for piped
    preset output, which is the only output mirage produces.

    Args:
        fmt (LogFormat): the parsed format.
    """
    if fmt.template is None:
        return False
    cursor = 0
    while True:
        cursor = fmt.template.find("%", cursor)
        if cursor == -1 or cursor + 1 == len(fmt.template):
            return False
        if fmt.template[cursor + 1] in ("d", "D"):
            return True
        cursor += 2


def abbrev_width(value: FlagValue, fallback: int) -> int:
    """How many hex digits ``--short`` keeps.

    The repository's own width bare, and otherwise the number given,
    read as strtoul reads it, between git's four and the whole id.

    Args:
        value (FlagValue): the option's value.
        fallback (int): the repository's own width.
    """
    if not isinstance(value, str):
        return fallback
    digits = re.match(r"\s*\d+", value)
    width = int(digits.group()) if digits else 0
    return min(max(width, ABBREV_FLOOR), FULL_SHA)


def abbrev_length(packed: int) -> int:
    """How many hex digits an abbreviated id needs in a repository.

    git widens the abbreviation as a repository grows, so ``--oneline``
    on a large repository prints nine characters where a fresh one
    prints seven, and a build that always printed seven disagreed with
    real git on every line of every big repository.

    Measured against git 2.50.1 rather than read off its source, and the
    boundary is sharp: 16,383 packed objects abbreviate to 7 and 16,384
    to 8, which is one hex digit per two bits of object count, floored
    at git's seven. Confirmed again at 20,102 (8), 70,102 (9) and
    184,401 (9).

    Only packed objects count. The same 70,102 objects abbreviate to 7
    while loose and to 9 once packed, which is consistent with it being
    an estimate: a pack index states its object count in its header,
    while counting loose objects means walking 256 directories.

    Args:
        packed (int): how many objects the repository's packs hold.
    """
    return max(SHORT_SHA, -(-packed.bit_length() // 2))


# An id cut to a width as git prints it: lengthened until no other
# object shares the prefix (``Abbreviator.cut``).
Cut = Callable[[bytes, int], str]
# An id as one command prints it, at its width (``Cut`` bound to one).
Abbreviate = Callable[[bytes], str]


def subject(commit: Commit) -> str:
    """The first paragraph of a commit message, folded onto one line.

    Args:
        commit (Commit): the commit to read.
    """
    text = decode_text(commit.message)
    return _subject_folded(text)


def oneline(commit: Commit, abbreviate: Abbreviate) -> str:
    """One ``--oneline`` row: abbreviated id then subject.

    Args:
        commit (Commit): the commit to render.
        abbreviate (Abbreviate): how the id prints.
    """
    return f"{abbreviate(commit.id)} {subject(commit)}"


def _trim_line(line: str) -> str:
    """Remove Git's trailing line whitespace in one backward pass.

    Args:
        line (str): one decoded message line, without its newline.
    """
    return line.rstrip(" \t\r")


def message_block(commit: Commit) -> list[str]:
    """A commit message indented the way log and show print it.

    Every line is indented by four spaces, blank lines included, so an
    empty line inside a message renders as four spaces rather than as an
    empty one. Verified against git 2.47.3; it is trailing whitespace on
    purpose.

    Args:
        commit (Commit): the commit to render.
    """
    text = decode_text(commit.message)
    lines = [_trim_line(line) for line in text.split("\n")]
    start, end = 0, len(lines)
    while start < end and not lines[start]:
        start += 1
    while end > start and not lines[end - 1]:
        end -= 1
    return [INDENT + line for line in lines[start:end]]


def _merge_line(
    commit: Commit,
    abbreviate: Abbreviate,
    parents: Sequence[bytes] | None = None,
) -> list[str]:
    """The ``Merge:`` line every block preset prints for a merge, which
    git puts between the id and the author for both ``log`` and
    ``show``.

    Args:
        commit (Commit): the commit to render.
        abbreviate (Abbreviate): how a parent's id prints.
        parents (Sequence[bytes] | None): the parents to print, the
            commit's own when None.
    """
    shown = commit.parents if parents is None else parents
    if len(shown) <= 1:
        return []
    return [f"Merge: {' '.join(abbreviate(p) for p in shown)}"]


def preset_block(
    commit: Commit,
    kind: str,
    abbreviate: Abbreviate,
    date: DateMode = DEFAULT_DATE,
    mailmap: tuple[MailmapEntry, ...] = (),
    parents: Sequence[bytes] | None = None,
) -> list[str]:
    """The lines a block preset (short/medium/full/fuller/raw) prints
    under a commit's ``commit <id>`` line.

    Pinned against git 2.50: ``medium`` is the author, author date and
    indented message; ``short`` is the author and indented subject;
    ``full`` adds ``Commit:`` and drops both dates; ``fuller`` aligns four
    header lines to the ``AuthorDate:`` column.

    Args:
        commit (Commit): the commit to render.
        kind (str): the preset name, already validated.
        abbreviate (Abbreviate): how a parent's id prints.
        parents (Sequence[bytes] | None): the parents to print, the
            commit's own when None; a path-limited log prints the ones
            it kept, though raw prints the stored ones whatever the
            graph draws (git 2.47.3).
    """
    if kind == "raw":
        return [
            f"tree {commit.tree.decode()}",
            *[f"parent {p.decode()}" for p in commit.parents],
            f"author {decode_text(commit.author)} "
            + show_date(commit.author_time, commit.author_timezone, RAW_DATE),
            f"committer {decode_text(commit.committer)} "
            + show_date(commit.commit_time, commit.commit_timezone, RAW_DATE),
            "",
            *message_block(commit),
        ]
    author = mapped_identity(decode_text(commit.author), mailmap)
    committer = mapped_identity(decode_text(commit.committer), mailmap)
    lines = _merge_line(commit, abbreviate, parents)
    if kind == "medium":
        lines.extend(
            [
                f"Author: {author}",
                "Date:   "
                + show_date(commit.author_time, commit.author_timezone, date),
                "",
                *message_block(commit),
            ]
        )
        return lines
    if kind == "short":
        message = decode_text(commit.message)
        lines.extend(
            [
                f"Author: {author}",
                "",
                *[INDENT + line for line in _subject_lines(message)],
            ]
        )
        return lines
    if kind == "full":
        lines.extend(
            [
                f"Author: {author}",
                f"Commit: {committer}",
                "",
                *message_block(commit),
            ]
        )
        return lines
    lines.extend(
        [
            f"Author:     {author}",
            "AuthorDate: "
            + show_date(commit.author_time, commit.author_timezone, date),
            f"Commit:     {committer}",
            "CommitDate: "
            + show_date(commit.commit_time, commit.commit_timezone, date),
            "",
            *message_block(commit),
        ]
    )
    return lines


def _subject_lines(message: str) -> list[str]:
    """The subject paragraph's lines, with Git's trailing whitespace removed.

    Args:
        message (str): the decoded commit message.
    """
    text = re.sub(r"^(?:[ \t\r]*\n)+", "", message)
    head = re.split(r"\n[ \t\r]*\n", text, maxsplit=1)[0]
    lines = [_trim_line(part) for part in head.split("\n")]
    return [line for line in lines if line]


def _subject_folded(message: str) -> str:
    """git's %s: the first paragraph folded onto one line.

    Args:
        message (str): the decoded commit message.
    """
    return " ".join(_subject_lines(message))


def _body(message: str) -> str:
    """git's %b: the text after the subject and blank separator lines.

    Args:
        message (str): the decoded commit message.
    """
    text = re.sub(r"^(?:[ \t\r]*\n)+", "", message)
    separator = re.search(r"\n(?:[ \t\r]*\n)+(?:[ \t\r]+$)?", text)
    return "" if separator is None else text[separator.end() :]


def render_template(
    template: str,
    commit: Commit,
    abbreviate: Abbreviate,
    decor: Decorations | None,
    date: DateMode = DEFAULT_DATE,
    mailmap: tuple[MailmapEntry, ...] = (),
    parents: Sequence[bytes] | None = None,
    notes: str = "",
    mark: str = RIGHT_MARK,
    entry: ReflogEntry | None = None,
) -> str:
    """Expand a format:/tformat: template for one commit.

    The scan matches git's behaviour pinned in docker: an
    unknown or incomplete placeholder stays verbatim (``%q`` prints
    ``%q``), ``%%`` is a literal percent, and ``%xHH`` names a raw
    output byte (``%x80`` is the single byte 0x80, carried by the
    shell's byte-escape convention until ``encode_text`` writes it).
    Explicit cursor, one pass, like the stat -c engine.

    Args:
        template (str): the placeholder string.
        commit (Commit): the commit to render.
        abbreviate (Abbreviate): how %h/%p/%t print an id.
        decor (Decorations | None): ref labels for %d/%D.
        notes (str): replacement for %N, kept literal by rev-list.
        parents (Sequence[bytes] | None): the parents %p/%P print, the
            commit's own when None.
        mark (str): what %m prints.
        entry (ReflogEntry | None): the ref's move %gd and its kin print,
            nothing for a commit no reflog named.
    """
    # A reflog's commit is not read when the format names only its id.
    message = decode_text(commit.message or b"")
    labels = [] if decor is None else decor.get(commit.id, [])
    given = {"N": notes, "m": mark}
    closed = template.rfind(")")
    out: list[str] = []
    i = 0
    while i < len(template):
        char = template[i]
        if char != "%" or i + 1 == len(template):
            out.append(char)
            i += 1
            continue
        marker = template[i + 1]
        # One left open is text, told without looking to the end for each.
        opened = i > closed and template.startswith(OPEN_COLOR, i)
        if not opened and (color := COLOR.match(template, i)):
            i = color.end()
            continue
        expanded = given.get(marker)
        if expanded is None:
            expanded = _simple_placeholder(
                marker, commit, message, abbreviate, labels, parents
            )
        if expanded is not None:
            out.append(expanded)
            i += 2
            continue
        if marker in ("a", "c", "g") and i + 2 < len(template):
            field = template[i + 2]
            pair = (
                _reflog_placeholder(field, entry, mailmap)
                if marker == "g"
                else _ident_placeholder(marker, field, commit, date, mailmap)
            )
            if pair is not None:
                out.append(pair)
                i += 3
                continue
        if (
            marker == "x"
            and i + 3 < len(template)
            and template[i + 2] in HEX_DIGITS
            and template[i + 3] in HEX_DIGITS
        ):
            out.append(byte_char(int(template[i + 2 : i + 4], 16)))
            i += 4
            continue
        out.append(char + marker)
        i += 2
    return "".join(out)


def _simple_placeholder(
    marker: str,
    commit: Commit,
    message: str,
    abbreviate: Abbreviate,
    labels: list[str],
    parents: Sequence[bytes] | None = None,
) -> str | None:
    """One single-letter placeholder's value, None when it is not one.

    Args:
        marker (str): the character after ``%``.
        commit (Commit): the commit to render.
        message (str): the decoded message.
        abbreviate (Abbreviate): how an id prints.
        labels (list[str]): decoration labels for %d/%D.
        parents (Sequence[bytes] | None): the parents %p/%P print.
    """
    if marker == "H":
        return commit.id.decode()
    if marker == "h":
        return abbreviate(commit.id)
    if marker == "T":
        return cast(bytes, commit.tree).decode()
    if marker == "t":
        return abbreviate(cast(bytes, commit.tree))
    shown = commit.parents if parents is None else parents
    if marker == "P":
        return " ".join(p.decode() for p in shown)
    if marker == "p":
        return " ".join(abbreviate(p) for p in shown)
    if marker == "s":
        return _subject_folded(message)
    if marker == "f":
        line = message.lstrip(" \t\r\n").partition("\n")[0]
        clean = re.sub(r"[^a-zA-Z0-9_.]+", "-", line).lstrip("-").rstrip(".-")
        return re.sub(r"\.{2,}", ".", clean)
    if marker == "b":
        return _body(message)
    if marker == "B":
        return message
    if marker == "D":
        return ", ".join(labels)
    if marker == "d":
        return f" ({', '.join(labels)})" if labels else ""
    if marker == "n":
        return "\n"
    if marker == "%":
        return "%"
    return None


def _ident_field(
    text: str, field: str, mailmap: tuple[MailmapEntry, ...]
) -> str | None:
    """The name (``n``) or email (``e``) of an identity, a capital reading
    it through the mailmap; None for any other field.

    Args:
        text (str): the identity, ``Name <email>``.
        field (str): the placeholder's last letter.
        mailmap (tuple[MailmapEntry, ...]): the worktree mailmap.
    """
    if field in ("N", "E"):
        text = mapped_identity(text, mailmap)
    if field in ("n", "N"):
        marker = text.rfind(" <")
        return text[:marker] if marker != -1 else text
    if field in ("e", "E"):
        start, end = text.rfind("<"), text.rfind(">")
        return text[start + 1 : end] if 0 <= start < end else ""
    return None


def _reflog_placeholder(
    field: str, entry: ReflogEntry | None, mailmap: tuple[MailmapEntry, ...]
) -> str | None:
    """A reflog placeholder's value (%gd, %gs, ...), empty for a commit no
    reflog named, None when it is not one.

    Args:
        field (str): the letter after ``%g``.
        entry (ReflogEntry | None): the ref's move.
        mailmap (tuple[MailmapEntry, ...]): the worktree mailmap.
    """
    if entry is None:
        return "" if field in "dDsnNeE" else None
    if field in ("d", "D"):
        return entry.short if field == "d" else entry.selector
    if field == "s":
        return entry.message
    return _ident_field(entry.who, field, mailmap)


def _ident_placeholder(
    who: str,
    field: str,
    commit: Commit,
    date: DateMode,
    mailmap: tuple[MailmapEntry, ...],
) -> str | None:
    """An author/committer placeholder's value (%an, %cd, ...).

    Uppercase identity placeholders always apply the worktree mailmap.

    Args:
        who (str): ``a`` or ``c``.
        field (str): the letter after it.
        commit (Commit): the commit to render.
        date (DateMode): the ``--date`` style, which ``%ad`` follows and
            the fixed styles take their clock from.
        mailmap (tuple[MailmapEntry, ...]): the worktree mailmap.
    """
    ident: bytes = commit.author if who == "a" else commit.committer
    named = _ident_field(decode_text(ident), field, mailmap)
    if named is not None:
        return named
    time = commit.author_time if who == "a" else commit.commit_time
    zone = commit.author_timezone if who == "a" else commit.commit_timezone
    if field == "d":
        return show_date(time, zone, date)
    if field in FIXED_DATE_KINDS:
        return show_date(
            time,
            zone,
            replace(
                date, kind=FIXED_DATE_KINDS[field], local=False, strftime=""
            ),
        )
    return None


def abbreviated_ids(
    commit: Commit,
    pretty: LogFormat,
    abbrev_commit: bool,
    parents: Sequence[bytes] | None = None,
) -> list[bytes]:
    """The ids ``commit_header`` prints abbreviated, which a command
    learns before it renders (``Abbreviator.learn``): the commit's under
    ``--abbrev-commit``, those a template's ``%h``, ``%t`` and ``%p``
    name, and a merge's parents on a preset's ``Merge:`` line.

    A preset prints the commit's own id whole otherwise, so a plain
    ``log`` learns nothing. A template is read loosely: ``%%h`` learns an
    id it never prints, which costs a read and nothing else.

    Args:
        commit (Commit): the commit to render.
        pretty (LogFormat): how the commit renders.
        abbrev_commit (bool): whether the header prints the commit's id
            abbreviated.
        parents (Sequence[bytes] | None): the parents the header prints,
            the commit's own when None.
    """
    shown = commit.parents if parents is None else parents
    own: list[bytes] = [commit.id] if abbrev_commit else []
    if pretty.kind == "oneline":
        return own
    if pretty.kind in TEMPLATE_KINDS:
        template = pretty.template or ""
        return [
            *([commit.id] if "%h" in template else []),
            *([cast(bytes, commit.tree)] if "%t" in template else []),
            *(shown if "%p" in template else []),
        ]
    if pretty.kind == "raw" or len(shown) <= 1:
        return own
    return [*own, *shown]


def commit_header(
    commit: Commit,
    display: CommitDisplay,
    width: int,
    cut: Cut,
    decor: Decorations | None,
    parents: Sequence[bytes] | None = None,
    terminator: str = "\n",
    mark: str = RIGHT_MARK,
    entry: ReflogEntry | None = None,
) -> bytes:
    """One commit's header, as ``log`` and ``show`` print it.

    ``format:`` is a separator, so a single commit prints with no
    trailing newline at all; ``tformat:`` terminates the entry even
    when it renders empty, except that an empty template prints
    nothing, which is how ``--format=`` stays silent. Bytes go out
    through ``encode_text`` because ``%xHH`` names a raw byte. Pinned
    against git 2.37 and 2.54. A decorated preset labels the commit
    after its id. The mark goes before the id of a boundary commit, and
    of any under ``--left-right``, in every format but a template (git
    2.50.1).

    Args:
        commit (Commit): the commit to render.
        display (CommitDisplay): the invocation's presentation flags.
        width (int): abbreviated id width for this repository.
        cut (Cut): how an id prints at a width, learned for the
            commit's ids.
        decor (Decorations | None): ref labels when the format asked.
        parents (Sequence[bytes] | None): the parents to print, the
            commit's own when None.
        terminator (str): boundary for oneline and tformat records.
        mark (str): what %m prints.
        entry (ReflogEntry | None): the ref's move that named the commit,
            which stands for the subject under oneline and gets two lines
            of its own in a block preset.
    """
    fmt = display.pretty
    decorated = display.decorate is not Decoration.NONE
    marked = display.left_right or mark == BOUNDARY_MARK
    lead = f"{mark} " if marked else ""

    length = width if display.abbrev_commit else FULL_SHA

    def abbreviate(oid: bytes) -> str:
        return cut(oid, width)

    def shown(oid: bytes) -> str:
        return cut(oid, length)

    if fmt.kind == "oneline":
        line = (
            render_template(
                "%h%d %s" if entry is None else "%h%d %gD: %gs",
                commit,
                shown,
                decor,
                entry=entry,
            )
            if decorated or entry is not None
            else oneline(commit, shown)
        )
        return encode_text(lead + line + terminator)
    if fmt.kind in TEMPLATE_KINDS:
        rendered = render_template(
            fmt.template or "",
            commit,
            abbreviate,
            decor,
            display.date,
            display.mailmap,
            parents,
            mark=mark,
            entry=entry,
        )
        if fmt.kind == "tformat":
            return encode_text(rendered + terminator) if fmt.template else b""
        return encode_text(rendered)
    block = preset_block(
        commit,
        fmt.kind,
        abbreviate,
        display.date,
        display.mailmap if display.use_mailmap else (),
        parents,
    )
    head = f"commit {lead}{shown(commit.id)}"
    if decorated:
        head += render_template("%d", commit, abbreviate, decor)
    if entry is not None:
        head += (
            f"\nReflog: {entry.selector} ({entry.who})"
            f"\nReflog message: {entry.message}"
        )
    return encode_text("\n".join((head, *block)) + "\n")
