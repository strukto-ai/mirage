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

from collections.abc import Sequence

from mirage.commands.builtin.generic.cp.constants import (
    ALL_KEEP,
    CONTEXT_IGNORED,
    DEFAULT_KEEP,
    DEREF_OPTIONS,
    LOOP_CHECKED,
    NO_SELINUX,
    PRESERVE_ATTRS,
    REFLINK_MODES,
    SPARSE_MODES,
    UPDATE_MODES,
)
from mirage.commands.builtin.generic.cp.types import CpFlags
from mirage.commands.builtin.utils.backup import backup_control
from mirage.commands.builtin.utils.constants import DEFAULT_BACKUP_SUFFIX
from mirage.commands.errors import UsageError
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.commands.spec.usage import usage_hint, word_refusal_error
from mirage.commands.spec.word_choice import WordMatch, match_word
from mirage.commands.types import Context
from mirage.shell.bytes import encode_text
from mirage.types import CopyDeref, PathSpec


def update_mode(cmd_name: str, fl: FlagView) -> str | None:
    """Resolve ``-u``/``--update[=UPDATE]`` to a GNU update mode.

    Args:
        cmd_name (str): Command name for the invalid-argument error.
        fl (FlagView): Parsed flag view holding ``update``.
    """
    value = fl.raw("update")
    if value in (None, False):
        return None
    if value is True:
        return "older"
    word = str(value)
    match = match_word(word, UPDATE_MODES)
    if isinstance(match, WordMatch):
        return match.word
    raise word_refusal_error(
        cmd_name, "--update", word, UPDATE_MODES, 1, match.kind
    )


def _typed_modes(
    occurrences: Sequence[tuple[str, FlagValue]],
) -> tuple[str | None, str, str, list[str]]:
    """What cp's option loop checks, read in the order typed: the update
    mode, the sparse and reflink words, and the warning each
    ``--context=CTX`` earns on the way.

    cp refuses a word as it reads it, so the first one typed is the one
    reported, after the warnings typed before it: an ``--update``,
    ``--sparse`` or ``--reflink`` word, an attribute ``--preserve`` or
    ``--no-preserve`` names, or a second ``-t``. A bare ``--reflink`` is
    ``always``; ``-Z`` and a bare ``--context`` ask for the default
    context, which changes nothing without SELinux.

    Args:
        occurrences (Sequence[tuple[str, FlagValue]]): the options in
            ``LOOP_CHECKED``, in the order typed.

    Raises:
        UsageError: the first option cp refuses, after the warnings.
    """
    update: str | None = None
    words = {"sparse": "auto", "reflink": "auto"}
    choices = {"sparse": SPARSE_MODES, "reflink": REFLINK_MODES}
    warnings: list[str] = []
    targets = 0
    for name, value in occurrences:
        if value is None or value is False:
            continue
        try:
            if name == "context":
                if isinstance(value, str):
                    warnings.append(CONTEXT_IGNORED)
            elif name == "target_directory":
                targets += 1
                if targets > 1:
                    raise UsageError(
                        "cp: multiple target directories specified", 1
                    )
            elif name in ("preserve", "no_preserve"):
                if value is not True:
                    _attr_words(f"--{name.replace('_', '-')}", str(value))
            elif value is True:
                if name == "update":
                    update = "older"
                else:
                    words[name] = "always"
            else:
                allowed = UPDATE_MODES if name == "update" else choices[name]
                match = match_word(str(value), allowed)
                if not isinstance(match, WordMatch):
                    raise word_refusal_error(
                        "cp", f"--{name}", str(value), allowed, 1, match.kind
                    )
                if name == "update":
                    update = match.word
                else:
                    words[name] = match.word
        except UsageError as refused:
            raise after(warnings, refused) from refused
    return update, words["sparse"], words["reflink"], warnings


async def loop_refusal(
    ctx: Context, refusals: Sequence[tuple[int, str]]
) -> tuple[bytes, int] | None:
    """What cp refuses or warns of among the options typed before a
    refused word.

    GNU cp checks each word as its getopt loop takes it and warns of an
    ignored ``--context`` there, and the loop stops at the first word
    getopt refuses, so `cp --reflink=bogus --nope a b` refuses the word,
    and `cp --context=x --nope a b` warns before getopt's line. What cp
    checks once the loop is done (``--backup``'s word, an SELinux
    context to preserve) is never reached.

    Args:
        ctx (Context): the line's context, its flags as the loop reads
            them.
        refusals (Sequence[tuple[int, str]]): the parser's refusals, each
            as how many tape entries it read before it and the line getopt
            printed for it; cp's loop stops at the first.

    Returns:
        tuple[bytes, int] | None: cp's stderr and exit status, or None
            when nothing before the word is refused or warned of.
    """
    read, line = refusals[0]
    fl = FlagView(ctx.flags, spec=SPECS["cp"])
    try:
        _, _, _, warnings = _typed_modes(
            fl.occurrences_before(read, *LOOP_CHECKED)
        )
    except UsageError as refused:
        return encode_text(f"{refused}\n"), refused.exit_code
    if not warnings:
        return None
    return encode_text(
        "\n".join([*warnings, line, usage_hint("cp")]) + "\n"
    ), 1


def backup_raw(fl: FlagView) -> str | bool | None:
    """The raw ``-b``/``--backup`` value, absent shapes reading as None.

    The parser lands both spellings on the canonical ``backup`` dest, so
    the key already carries GNU's last-occurrence-wins value.

    Args:
        fl (FlagView): Parsed flag view holding ``backup``.
    """
    value = fl.raw("backup")
    if isinstance(value, (str, bool)):
        return value
    return None


def suffix_flag(fl: FlagView) -> str | None:
    """The ``--suffix`` value, an empty one reading as absent.

    GNU 9.7 ``cp --backup --suffix= f g`` writes the default ``g~``, not
    a backup whose name is the original's.

    Args:
        fl (FlagView): Parsed flag view holding ``suffix``.
    """
    return fl.as_str("suffix") or None


def target_flags(cmd_name: str, fl: FlagView) -> tuple[PathSpec | None, bool]:
    """Resolve ``-t``/``--target-directory`` and ``-T``, rejecting both.

    Args:
        cmd_name (str): Command name for the conflict error.
        fl (FlagView): Parsed flag view.
    """
    raw = fl.raw("target_directory")
    target_dir = raw if isinstance(raw, PathSpec) else None
    no_target = fl.as_bool("no_target_directory")
    if target_dir is not None and no_target:
        raise UsageError(
            f"{cmd_name}: cannot combine --target-directory (-t) and "
            "--no-target-directory (-T)",
            1,
        )
    return target_dir, no_target


def _attr_words(option: str, text: str) -> tuple[frozenset[str], bool]:
    """The attributes one ``--preserve`` or ``--no-preserve`` value
    names, comma-separated, each word or a prefix of one; and whether it
    names ``context`` itself, which ``all`` does not.

    Args:
        option (str): ``--preserve`` or ``--no-preserve``, for the refusal.
        text (str): the value as typed.
    """
    named: set[str] = set()
    context = False
    for word in text.split(","):
        match = match_word(word, PRESERVE_ATTRS)
        if not isinstance(match, WordMatch):
            raise word_refusal_error(
                "cp", option, word, PRESERVE_ATTRS, 1, match.kind
            )
        if match.word == "all":
            named |= ALL_KEEP
        else:
            named.add(match.word)
            context = context or match.word == "context"
    return frozenset(named), context


def preserved(fl: FlagView) -> frozenset[str]:
    """What ``-p``, ``-a``, ``--preserve`` and ``--no-preserve`` keep, read
    in the order typed, a later one adding to or taking from what the
    earlier ones kept. A security context named outright is refused, as
    it is without SELinux, unless a later option drops it; one
    ``-a`` or ``all`` keeps is left out quietly. Hard links (``links``)
    have nothing to keep here.

    Args:
        fl (FlagView): Flag view constructed with the cp spec.
    """
    kept: set[str] = set()
    required = False
    for name, value in fl.occurrences(
        "p", "archive", "preserve", "no_preserve"
    ):
        if value is False or value is None:
            continue
        if name == "archive":
            kept |= ALL_KEEP
        elif name == "p" or value is True:
            kept |= DEFAULT_KEEP
        elif name == "preserve":
            named, context = _attr_words("--preserve", str(value))
            kept |= named
            required = required or context
        else:
            named, _ = _attr_words("--no-preserve", str(value))
            kept -= named
            required = required and "context" not in named
    if required:
        raise UsageError(NO_SELINUX, 1)
    return frozenset(kept)


def mode_dropped(fl: FlagView) -> bool:
    """Whether a ``--no-preserve`` named the mode, so a new copy takes
    the default mode under the umask rather than its source's (GNU).

    Args:
        fl (FlagView): Flag view constructed with the cp spec.
    """
    return any(
        "mode" in _attr_words("--no-preserve", str(value))[0]
        for _, value in fl.occurrences("no_preserve")
        if isinstance(value, str)
    )


def parse_flags(fl: FlagView) -> CpFlags:
    """Parse the cp flag bag once into a frozen struct.

    ``-f`` is an accepted no-op, ``-i`` asks before each overwrite,
    and ``--strip-trailing-slashes`` is a no-op because PathSpec already
    normalizes trailing slashes. ``-l`` makes a hard link, which here is
    a copy, as ``ln`` makes one; it cannot be typed with ``-s``.

    Args:
        fl (FlagView): Flag view constructed with the cp spec.
    """
    update, sparse, reflink, warnings = _typed_modes(
        fl.occurrences(*LOOP_CHECKED)
    )
    try:
        return _checked_flags(fl, update, sparse, reflink, tuple(warnings))
    except UsageError as refused:
        raise after(warnings, refused) from refused


def after(warnings: Sequence[str], refused: UsageError) -> UsageError:
    """A refusal with the warnings the options earned ahead of it.

    Args:
        warnings (Sequence[str]): what the options earned as read.
        refused (UsageError): what cp refuses the line for.
    """
    if not warnings:
        return refused
    return UsageError("\n".join([*warnings, str(refused)]), refused.exit_code)


def _checked_flags(
    fl: FlagView,
    update: str | None,
    sparse: str,
    reflink: str,
    warnings: tuple[str, ...],
) -> CpFlags:
    """The flags once every word is read: what cp refuses of the options
    together, in its order, then the struct.

    Args:
        fl (FlagView): Flag view constructed with the cp spec.
        update (str | None): the update mode.
        sparse (str): ``--sparse``'s word.
        reflink (str): ``--reflink``'s word.
        warnings (tuple[str, ...]): what the options earned as read.
    """
    if fl.as_bool("link") and fl.as_bool("symbolic_link"):
        raise UsageError(
            "cp: cannot make both hard and symbolic links\n"
            f"{usage_hint('cp')}",
            1,
        )
    suffix = suffix_flag(fl)
    # A backup type cp cannot read is refused after the options that
    # cannot go together, so its refusal waits for those.
    bad_backup: UsageError | None = None
    control: str | None = None
    try:
        control = backup_control("cp", backup_raw(fl), suffix)
    except UsageError as refused:
        bad_backup = refused
    # -i and -n set one answer, so the later of the two wins.
    asking = fl.typed_order("interactive", "no_clobber")
    no_clobber = bool(asking) and asking[-1] == "no_clobber"
    if (
        control is not None
        and control != "none"
        and (no_clobber or update == "none-fail")
    ):
        raise UsageError(
            "cp: --backup is mutually exclusive with -n or "
            f"--update=none-fail\n{usage_hint('cp')}",
            1,
        )
    if reflink == "always" and sparse != "auto":
        raise UsageError(
            "cp: --reflink can be used only with --sparse=auto\n"
            f"{usage_hint('cp')}",
            1,
        )
    if bad_backup is not None:
        raise bad_backup
    target_dir, no_target = target_flags("cp", fl)
    recursive = fl.as_bool("recursive") or fl.as_bool("archive")
    typed = fl.typed_order(*DEREF_OPTIONS)
    # With no link option a recursive copy copies links as links and any
    # other copy follows them (GNU cp 9.7 with none of -H, -L, -P, -d).
    dereference = (
        DEREF_OPTIONS[typed[-1]]
        if typed
        else CopyDeref.NEVER
        if recursive
        else CopyDeref.ALWAYS
    )
    return CpFlags(
        recursive=recursive,
        no_clobber=no_clobber,
        interactive=bool(asking) and asking[-1] == "interactive",
        verbose=fl.as_bool("verbose") or fl.as_bool("debug"),
        debug=fl.as_bool("debug"),
        update=update,
        backup=control,
        suffix=suffix if suffix is not None else DEFAULT_BACKUP_SUFFIX,
        target_dir=target_dir,
        no_target_dir=no_target,
        dereference=dereference,
        preserve=preserved(fl),
        default_mode="mode" not in preserved(fl) and mode_dropped(fl),
        parents=fl.as_bool("parents"),
        link=(
            "symbolic"
            if fl.as_bool("symbolic_link")
            else "hard"
            if fl.as_bool("link")
            else None
        ),
        remove_destination=fl.as_bool("remove_destination"),
        attributes_only=fl.as_bool("attributes_only"),
        force=fl.as_bool("force"),
        sparse=sparse,
        reflink=reflink,
        warnings=warnings,
    )
