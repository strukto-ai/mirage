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

from collections.abc import Mapping, Sequence
from dataclasses import replace
from typing import NamedTuple

from mirage.commands.cli.cobra import (
    COBRA_EXIT,
    cobra_help,
    cobra_refusal,
    group_message,
    unknown_command,
)
from mirage.commands.cli.commander import (
    COMMANDER_EXIT,
    commander_help,
    excess_arguments,
    help_children,
    missing_value,
    unknown_option,
)
from mirage.commands.cli.constants import (
    CLAP_EXIT,
    CLAP_VERSION_OPTION,
    CLICK_EXIT,
    GIT_LONG_OPTIONS,
    GIT_SYNOPSES,
    HELP_EXIT,
    POPPLER_EXIT,
    USAGE_EXIT,
    VERSION_OPTION,
)
from mirage.commands.cli.refusal import (
    HELP_SWITCH,
    clap_option,
    clap_value_refusal,
    click_parts,
    click_unknown,
    git_option_refusal,
)
from mirage.commands.cli.types import (
    CLI,
    DefaultCommandRoot,
    HelpCommandRoot,
    LeafParse,
    OptionalCommandRoot,
    WalkFlagBag,
    WalkResult,
    WalkWord,
)
from mirage.commands.spec.compile import (
    CompiledSpec,
    compile_spec,
    expand_long,
)
from mirage.commands.spec.constants import (
    FLOAT_VALUE,
    HELP_OPTION,
    INT_VALUE,
    NEGATIVE_NUMBER,
)
from mirage.commands.spec.help import (
    argparse_help,
    clap_group_refusal,
    clap_unexpected_argument,
    poppler_help,
    render_help,
    usage_line,
)
from mirage.commands.spec.parser import ParsedArgs, parse_command
from mirage.commands.spec.types import (
    Argument,
    CommandSpec,
    UsageStyle,
    WordKind,
)
from mirage.policy.match.grammar import flag_facts
from mirage.policy.types import FlagFact
from mirage.shell.bytes import encode_text
from mirage.types import PathSpec
from mirage.version import __version__

# A textual rest operand is a CLI node's pass-through form: parsed under
# unknown_is_operand, it takes the undeclared dashed tokens the node does
# not refuse, which is what a program parsing its own argv needs. "str",
# not "path", so nothing is cwd-resolved or routed. Only that parse
# reads the rest kind this way: a GNU command's textual rest is a list
# of operands, which is why basename has one and still refuses an option
# it does not know.
PASSTHROUGH_REST = Argument("args", nargs="*", metavar="")

# Cobra accepts a leaf's repository selector before the verb, too.
# Keep its original position in the policy's word and flag records.
GH_GROUP = CommandSpec(name="gh", arguments=(Argument("-R", "--repo"),))


def _verb_display(child: CommandSpec) -> str:
    """A subcommand's row label: ``name (alias, ...)`` like argparse.

    Args:
        child (CommandSpec): the subcommand node.
    """
    if child.aliases:
        return f"{child.name} ({', '.join(child.aliases)})"
    return child.name


def find_child(node: CommandSpec, word: str) -> CommandSpec | None:
    """The subcommand a word names, by canonical name or alias.

    Args:
        node (CommandSpec): the group being descended.
        word (str): the verb word as typed.
    """
    children = help_children(node)
    return next(
        (c for c in children if word == c.name or word in c.aliases),
        None,
    )


def find_node(
    spec: CommandSpec, verbs: Sequence[str]
) -> tuple[CommandSpec, tuple[str, ...]] | None:
    """Descend a tree by verb words, None if a word names no subcommand.

    Returns the node and its canonical path, so an alias renders under
    the name it resolves to, the attribution rule ``walk`` uses. This is
    introspection only (``man``): no options are parsed and no usage
    error is produced, so a caller gets the node or nothing.

    Args:
        spec (CommandSpec): the root of the tree.
        verbs (Sequence[str]): verb words after the head, aliases
            allowed.
    """
    node = spec
    path: tuple[str, ...] = ()
    for word in verbs:
        child = find_child(node, word)
        if child is None:
            return None
        node = child
        path = path + (child.name,)
    return node, path


def env_names(node: CommandSpec) -> frozenset[str]:
    """Every ``Argument.env`` variable a program tree reads.

    The env-plane fill step asks this per installed head word on the
    line, so a managed name a CLI reads from the environment joins the
    fetch set even though no ``$NAME`` appears in the line's text.

    Args:
        node (CommandSpec): the tree's root (or any subtree).
    """
    out = {
        opt.env for opt in compile_spec(node).options if opt.env is not None
    }
    for child in node.subcommands:
        out |= env_names(child)
    return frozenset(out)


def invoked_env_names(
    spec: CommandSpec, words: frozenset[str] | None
) -> frozenset[str]:
    """Env names on the verb paths the line's words could select.

    The words prune the tree: a subcommand joins only when some word
    spells its name or an alias, recursively, so a bare head reads the
    root's env names and ``ntn api get`` adds exactly the api and get
    nodes. A word doubling as an operand over-selects, which costs one
    fetch; a verb can never hide, because dispatch only runs a verb the
    line spells. None means a word no static read can spell (an
    expansion), where the whole tree is the only safe answer.

    Args:
        spec (CommandSpec): the tree's root (or any subtree).
        words (frozenset[str] | None): the invocation's literal
            argument words, None when one was dynamic.
    """
    if words is None:
        return env_names(spec)
    out = {
        opt.env for opt in compile_spec(spec).options if opt.env is not None
    }
    for child in spec.subcommands:
        if child.name in words or any(
            alias in words for alias in child.aliases
        ):
            out |= invoked_env_names(child, words)
    return frozenset(out)


def _optional_value(token: str | None) -> bool:
    """Whether a following word can supply an optional argument value."""
    return token is not None and (
        not token.startswith("-")
        or token == "-"
        or bool(NEGATIVE_NUMBER.match(token))
    )


def _supplied_option(
    cs: CompiledSpec, token: str, following: Sequence[str]
) -> tuple[str, int] | None:
    """The exact spelling certainly supplied by a dash token and its width."""
    if token.startswith("--"):
        spelling, eq, _ = token.partition("=")
        arity = cs.nargs_by_dest.get(cs.dest_of(spelling))
        if arity == 1 and eq:
            return spelling, 1
        if arity is not None:
            return (
                (spelling, arity + 1)
                if not eq and len(following) >= arity
                else None
            )
        if spelling in cs.long_optional_spellings:
            detached = (
                not eq
                and spelling in cs.detached_optional_spellings
                and _optional_value(following[0] if following else None)
            )
            return spelling, 2 if detached else 1
        if spelling in cs.long_bool_spellings:
            return None if eq else (spelling, 1)
        if spelling in cs.long_value_spellings:
            if eq:
                return spelling, 1
            return (spelling, 2) if following else None
        return None
    for vf in cs.attach_spellings:
        if token.startswith(vf) and len(token) > len(vf):
            return vf, 1
    for vf in cs.value_spellings:
        if token == vf or token.startswith(vf):
            arity = cs.nargs_by_dest.get(cs.dest_of(vf), 1)
            remaining = arity - (len(token) > len(vf))
            return (vf, remaining + 1) if len(following) >= remaining else None
    if token in cs.bool_spellings:
        detached = token in cs.detached_optional_spellings and _optional_value(
            following[0] if following else None
        )
        return token, 2 if detached else 1
    return None


def _claimed(
    carriers: Sequence[Mapping[str, str]], supplied: set[tuple[int, str]]
) -> frozenset[str]:
    """Variables every visited reader of which was supplied.

    Args:
        carriers (Sequence[Mapping[str, str]]): each visited level's
            ``env_by_dest`` table, in walk order.
        supplied (set[tuple[int, str]]): the (level, destination) pairs
            the line certainly fills.
    """
    claimed: set[str] = set()
    blocked: set[str] = set()
    for level, table in enumerate(carriers):
        for dest, variable in table.items():
            if (level, dest) in supplied:
                claimed.add(variable)
            else:
                blocked.add(variable)
    return frozenset(claimed - blocked)


def supplied_env_names(
    spec: CommandSpec, args: Sequence[str]
) -> frozenset[str]:
    """Env names whose every reader on the walked path is supplied.

    The parser never reads ``Argument.env`` for a destination the line
    already fills (typed outranks environment), so a supplied option's
    managed variable is not a read and must not fetch: a dead source
    would otherwise fail a line that never consults it. Tracking is by
    destination, never by bare name: two options may declare one
    variable, and a variable shared by a supplied and an unsupplied
    destination stays a read, because the unsupplied one still falls
    back to it. Presence is claimed only where consumption is certain,
    walking level by level the way ``walk`` does and matching only the
    exact-token forms. Anything subtler stops the scan -- keeping what
    was proven for a word that only ends option parsing (an operand
    under a remainder leaf, a verb that matches nothing; ``--`` also
    drops every variable readable below the group, since the walk
    keeps descending after it), and keeping nothing for a word whose
    consumption is in doubt (a cluster, an abbreviation, ``--help``) --
    so a wrong guess can only over-fetch, never skip a real read.

    Args:
        spec (CommandSpec): the installed tree's root.
        args (Sequence[str]): the invocation's literal argument words.
    """
    supplied: set[tuple[int, str]] = set()
    node = spec
    cs = compile_spec(node)
    carriers: list[Mapping[str, str]] = [cs.env_by_dest]
    i = 0
    while i < len(args):
        token = args[i]
        if token == "--":
            below: set[str] = set()
            for sub in node.subcommands:
                below |= env_names(sub)
            return _claimed(carriers, supplied) - below
        if token.startswith("-") and token != "-":
            if token == "--help" or token.startswith("--help="):
                return frozenset()
            hit = _supplied_option(cs, token, args[i + 1 :])
            if hit is None:
                return frozenset()
            spelling, consumed = hit
            supplied.add((len(carriers) - 1, cs.dest_of(spelling)))
            i += consumed
            continue
        if not node.subcommands:
            if cs.remainder:
                return _claimed(carriers, supplied)
            i += 1
            continue
        child = find_child(node, token)
        if child is None:
            return _claimed(carriers, supplied)
        node = child
        cs = compile_spec(node)
        carriers.append(cs.env_by_dest)
        i += 1
    return _claimed(carriers, supplied)


def parse_spec_for(
    leaf: CommandSpec,
    style: UsageStyle = UsageStyle.ARGPARSE,
    passthrough: bool = False,
    strict_options: bool = False,
) -> tuple[CommandSpec, bool]:
    """Add help or the CLI's pass-through grammar before parsing.

    The grammar rides on the leaf, as its compiled tables do, so each
    parse of the leaf reuses one spec object and hits the parse cache.

    Args:
        leaf (CommandSpec): selected grammar.
        style (UsageStyle): root parsing and help dialect.
        passthrough (bool): whether the CLI owns raw argv.
        strict_options (bool): whether long options require a full spelling.
    """
    stored = leaf.__dict__.get("_parse_specs")
    kept: dict[tuple[UsageStyle, bool, bool], tuple[CommandSpec, bool]] = (
        stored if isinstance(stored, dict) else {}
    )
    if kept is not stored:
        object.__setattr__(leaf, "_parse_specs", kept)
    key = (style, passthrough, strict_options)
    found = kept.get(key)
    if found is not None:
        return found
    grammar = leaf
    if passthrough:
        found = (
            replace(leaf, arguments=(*leaf.arguments, PASSTHROUGH_REST)),
            False,
        )
    else:
        allow_abbrev = leaf.allow_abbrev and not strict_options
        if leaf.usage_style is not style or leaf.allow_abbrev != allow_abbrev:
            grammar = replace(
                leaf, usage_style=style, allow_abbrev=allow_abbrev
            )
        found = (
            (grammar, False)
            if not grammar.add_help
            or any("--help" in arg.names for arg in grammar.arguments)
            else (listed_node(grammar, style), True)
        )
    kept[key] = found
    return found


def leaf_parse(
    root: CommandSpec,
    leaf: CommandSpec,
    path: Sequence[str],
    passthrough: bool = False,
) -> LeafParse:
    """How the run parses a CLI leaf's words, which a policy's reading
    of the line parses with too, so both see the same options.

    Clap, Cobra, Commander and hf's Click parser require complete
    options unless a leaf explicitly accepts dashed operands. Git
    resolves abbreviations against the verb's own full option table,
    and its revision walkers take whole words only.

    Args:
        root (CommandSpec): the tree's root, whose dialect every level
            speaks.
        leaf (CommandSpec): the leaf its walk resolved.
        path (Sequence[str]): the canonical verb path to the leaf.
        passthrough (bool): whether the CLI owns the leaf's raw argv
            (``owns_argv``).
    """
    strict_options = root.usage_style in (
        UsageStyle.CLICK,
        UsageStyle.CLAP,
        UsageStyle.COBRA,
        UsageStyle.COMMANDER,
    )
    spec, mirage_help = parse_spec_for(
        leaf, root.usage_style, passthrough, strict_options
    )
    return LeafParse(
        spec,
        mirage_help,
        passthrough or leaf.allow_dashed_operands or not strict_options,
        (
            GIT_LONG_OPTIONS.get(" ".join(path), ())
            if root.name == "git"
            else None
        ),
    )


def parse_leaf(
    cli: CLI,
    result: WalkResult,
    cwd: str,
    prog: str,
    env: Mapping[str, str] | None = None,
) -> ParsedArgs:
    """A walked line's leaf words, parsed as its run parses them
    (``leaf_parse``).

    Args:
        cli (CLI): the installed CLI.
        result (WalkResult): the walk that reached a leaf.
        cwd (str): working directory the line was typed under.
        prog (str): the head and the verb path.
        env (Mapping[str, str] | None): session environment.
    """
    assert result.leaf is not None
    rules = leaf_parse(cli.spec, result.leaf, result.path, owns_argv(cli))
    return parse_command(
        rules.spec,
        list(result.argv),
        cwd,
        prog,
        env,
        unknown_is_operand=rules.unknown_is_operand,
        abbreviations=rules.abbreviations,
    )


def leaf_options(
    cli: CLI,
    result: WalkResult,
    cwd: str,
    env: Mapping[str, str] | None = None,
) -> tuple[FlagFact, ...]:
    """The options a walked line carries at every level, by canonical
    spelling: typed, or filled from the environment, never a declared
    default. What a leaf's ``write_when`` is read against, so an
    abbreviation the parser accepts counts as the option it names.

    Args:
        cli (CLI): the installed CLI.
        result (WalkResult): the walk that reached a leaf.
        cwd (str): working directory the line was typed under.
        env (Mapping[str, str] | None): session environment.
    """
    prog = " ".join((cli.spec.name, *result.path))
    parsed = parse_leaf(cli, result, cwd, prog, env)
    return (
        *flag_facts(result.group_flags, result.present),
        *flag_facts(parsed.flags, (*parsed.typed_dests, *parsed.env_dests)),
    )


def reaches_service(spec: CLI) -> bool:
    """Whether this CLI reaches a service past the dispatcher.

    Its write verbs then go past the dispatcher's per-path invalidation,
    so the mounts its client may reach drop their caches after one
    (``MountRegistry.drop_caches``). A configured CLI can declare that
    it writes exclusively through the session VFS, where the dispatcher
    enforces path policy and invalidates the affected mount itself.
    Accounts, scripts, host tools and machine programs can write to services.

    Args:
        spec (CLI): the installed root.
    """
    return (
        spec.host_tool
        or spec.script is not None
        or spec.program is not None
        or (spec.config_model is not None and not spec.vfs_only)
    )


def owns_argv(cli: CLI) -> bool:
    """Whether a program or script owns its complete argument list.

    Args:
        cli (CLI): registered execution and grammar.
    """
    return (
        cli.script is not None or cli.program is not None
    ) and not cli.spec.arguments


def _click_help(name: str, spec: CommandSpec) -> str:
    usage, operands, options = click_parts(name, spec)
    lines = [usage]
    if spec.description:
        lines.extend(("", "  " + spec.description))
    commands: list[tuple[str, str]] = []
    helpers: list[tuple[str, str]] = []
    for child in sorted(spec.subcommands, key=lambda item: item.name):
        text = child.description or ""
        aliases = [a for a in child.aliases if not a.startswith("-")]
        if aliases:
            text += f" [alias: {', '.join(aliases)}]"
        section = helpers if child.name in ("env", "version") else commands
        section.append((child.name, text))
    for title, rows in (
        ("Arguments", operands),
        ("Options", options),
        ("Main commands", commands),
        ("Help commands", helpers),
    ):
        if not rows:
            continue
        lines.extend(("", f"{title}:"))
        width = min(30, max(len(slot) for slot, _ in rows))
        for label, text in rows:
            if text and len(label) > width:
                lines.append(f"  {label}")
                label = ""
            lines.append(f"  {label.ljust(width)}  {text}".rstrip())
    if spec.epilog:
        lines.extend(
            ("", spec.epilog.replace(f"$ {spec.name} ", f"$ {name} "))
        )
    return "\n".join(lines) + "\n"


def node_help(
    name: str,
    node: CommandSpec,
    style: UsageStyle = UsageStyle.ARGPARSE,
) -> str:
    """A group node's help: the ordinary command help plus Commands rows.

    One renderer serves leaves and groups (a group is a spec whose
    operand is the subcommand word); the same text serves ``--help``
    (stdout, exit 0) and the bare-group refusal (stdout, exit 1,
    matching git).

    Args:
        name (str): full display path as typed, e.g. "gws gmail"; the
            head word is the installed name, so a renamed install
            renders its own spelling.
        node (CommandSpec): the group node.
        style (UsageStyle): the ROOT's dialect, never the node's: a
            program answers in one voice at every level, the same rule
            the leaf refusal follows.
    """
    listed = listed_node(node, style)
    if style is UsageStyle.COBRA:
        return cobra_help(name, listed)
    if style is UsageStyle.COMMANDER:
        return commander_help(name, listed)
    if style is UsageStyle.POPPLER:
        return poppler_help(name, listed)
    if style is UsageStyle.CLICK:
        return _click_help(name, listed)
    if style is UsageStyle.ARGPARSE:
        return argparse_help(name, listed, subcommand_rows(node))
    clap = style is UsageStyle.CLAP
    return render_help(
        name,
        listed,
        subcommands=subcommand_rows(node),
        style=style,
        synopsis=(
            clap_node_usage(name, node).removeprefix("Usage: ")
            if clap
            else None
        ),
    )


def subcommand_rows(node: CommandSpec) -> list[tuple[str, str]]:
    """The node's child rows, as the renderer lists them.

    Args:
        node (CommandSpec): the group node.
    """
    return [
        (_verb_display(child), child.description or "")
        for child in help_children(node)
    ]


def listed_node(
    node: CommandSpec, style: UsageStyle = UsageStyle.ARGPARSE
) -> CommandSpec:
    """The node as the renderer shows it, with `--help` filled in.

    --help is a registered option everywhere (argparse add_help, click
    add_help_option, withHelpSupport for leaves), so the listing shows
    it unless the node declares its own or answers the flag itself
    (owns_argv), where advertising it would promise a page mirage no
    longer renders. A refusal renders the same node a help page would,
    or its usage line would disagree with `--help`'s. Help is added to a
    temporary grammar without changing registration
    or validating the injected spelling against child commands.

    Args:
        node (CommandSpec): the node; a leaf parses against this form too.
        style (UsageStyle): the root's voice; argparse also takes ``-h``.
    """
    if not node.add_help or any(
        "--help" in arg.names for arg in node.arguments
    ):
        return node
    names = (
        ("-h", "--help")
        if style
        in (
            UsageStyle.ARGPARSE,
            UsageStyle.CLICK,
            UsageStyle.CLAP,
            UsageStyle.COBRA,
            UsageStyle.POPPLER,
            UsageStyle.COMMANDER,
        )
        and not any("-h" in arg.names for arg in node.arguments)
        else ("--help",)
    )
    help_argument = Argument(
        *names, action="store_true", help=HELP_OPTION.help
    )
    return replace(node, arguments=(*node.arguments, help_argument))


def _commander_excess(
    name: str,
    node: CommandSpec,
    cs: CompiledSpec,
    words: Sequence[str],
    options_ended: bool,
) -> WalkResult:
    """Commander's answer to operands a group takes none of.

    Commander reads the rest of the line before it counts them: an
    option the group does not declare is refused as unknown, ``--help``
    still prints the help, and past ``--`` every word is an operand.

    Args:
        name (str): display path walked so far, e.g. "tvly".
        node (CommandSpec): the group node being parsed.
        cs (CompiledSpec): the node's compiled grammar.
        words (Sequence[str]): the line from the first operand on.
        options_ended (bool): whether ``--`` came before it.
    """
    operands: list[str] = []
    ended = options_ended
    taking: str | None = None
    for word in words:
        if taking is not None:
            taking = None
            continue
        if not ended and word == "--":
            ended = True
            continue
        if ended or not word.startswith("-") or word == "-":
            operands.append(word)
            continue
        spelling = (
            word.partition("=")[0] if word.startswith("--") else word[:2]
        )
        if spelling in ("--help", "-h") and node.add_help and word == spelling:
            return WalkResult(
                output=encode_text(node_help(name, node, UsageStyle.COMMANDER))
            )
        if spelling in cs.long_optional_spellings:
            continue
        if word == spelling and (
            spelling in cs.long_bool_spellings or spelling in cs.bool_spellings
        ):
            continue
        if (
            spelling in cs.long_value_spellings
            or spelling in cs.value_spellings
        ):
            taking = spelling if word == spelling else None
            continue
        return _usage_error(
            name,
            node,
            f"unknown option: {word}",
            UsageStyle.COMMANDER,
            token=word,
        )
    if taking is not None:
        return _usage_error(
            name,
            node,
            f"error: option '{taking}' requires a value",
            UsageStyle.COMMANDER,
            missing=taking,
        )
    return WalkResult(
        output=encode_text(excess_arguments(operands)),
        stream="stderr",
        exit_code=COMMANDER_EXIT,
    )


def _usage_error(
    name: str,
    node: CommandSpec,
    message: str,
    style: UsageStyle,
    token: str | None = None,
    missing: str | None = None,
) -> WalkResult:
    """Group-level option refusal, in the dialect the CLI declares.

    git answers an unknown option in parse-options' words and its usage
    block, and the bare ``git`` with its one synopsis; both exit 129.
    ``-h`` puts the usage block on stdout and exits 0 (git 2.56), and the
    bare ``git -h`` prints the help. clap
    answers with the message, the one usage line and a footer pointing at
    --help, and exits 2, at every level of the tree; the exit code is the
    group's just as much as the leaf's, so reading the style here is what
    keeps `ntn --bogus` and `ntn pages get --bogus` from disagreeing.
    poppler's readers print the help page and exit 99, as their leaves do.

    Args:
        name (str): display path walked so far, e.g. "gws gmail".
        node (CommandSpec): the group node being parsed.
        message (str): first line of the refusal, in the default
            dialect; clap rewords the cases it words differently.
        style (UsageStyle): the root's dialect.
        token (str | None): the offending token when the refusal is an
            unrecognized option, which clap and git word their own way.
            None for the refusals whose wording the dialects share.
        missing (str | None): the option typed with no value after it,
            which commander words as its argument missing.
    """
    if style is UsageStyle.CLICK:
        text = click_unknown(name, node, token or message)
        return WalkResult(
            output=encode_text(text), stream="stderr", exit_code=CLICK_EXIT
        )
    if style is UsageStyle.COBRA:
        text = cobra_refusal(group_message(message, token), name, node)
        return WalkResult(
            output=encode_text(text), stream="stderr", exit_code=COBRA_EXIT
        )
    if style is UsageStyle.POPPLER:
        return WalkResult(
            output=encode_text(node_help(name, node, style)),
            stream="stderr",
            exit_code=POPPLER_EXIT,
        )
    if style is UsageStyle.COMMANDER:
        worded = None if missing is None else missing_value(missing, node)
        text = (
            unknown_option(token, [node])
            if token is not None
            else worded
            if worded is not None
            else f"{message}\n"
            if message.startswith("error: ")
            else f"error: {message}\n"
        )
        return WalkResult(
            output=encode_text(text), stream="stderr", exit_code=COMMANDER_EXIT
        )
    if style is UsageStyle.CLAP:
        first = (
            clap_unexpected_argument(token) if token is not None else message
        )
        return WalkResult(
            output=encode_text(
                clap_group_refusal(clap_node_usage(name, node), first)
            ),
            stream="stderr",
            exit_code=CLAP_EXIT,
        )
    if style is UsageStyle.GIT and token is not None:
        path = name.partition(" ")[2]
        # `git -h` is git's own help, as `git --help` is, and exits 0.
        if not path and token == HELP_SWITCH:
            return WalkResult(output=encode_text(node_help(name, node, style)))
        if not path:
            text = f"unknown option: {token}\nusage: {GIT_SYNOPSES[''][0]}\n"
            return WalkResult(
                output=encode_text(text), stream="stderr", exit_code=USAGE_EXIT
            )
        shown, refused = git_option_refusal(token, path, node)
        return WalkResult(
            output=encode_text(shown or refused),
            stream="stdout" if shown else "stderr",
            exit_code=HELP_EXIT if shown else USAGE_EXIT,
        )
    text = f"{message}\n\n{node_help(name, node, style)}"
    return WalkResult(
        output=encode_text(text), stream="stderr", exit_code=USAGE_EXIT
    )


def _clap_value(
    name: str, node: CommandSpec, argv: Sequence[str], start: int, at: int
) -> WalkResult:
    """clap's refusal of a value on a group's flag (``--help=x``), its
    usage built from the words the group took before it.

    Args:
        name (str): display path walked so far.
        node (CommandSpec): the group being walked.
        argv (Sequence[str]): the line's words.
        start (int): where the group's own words begin in ``argv``.
        at (int): where the flag stands in ``argv``.
    """
    text = clap_value_refusal(
        name,
        node,
        argv[start:],
        at - start,
        command=not isinstance(node, OptionalCommandRoot),
    )
    return WalkResult(
        output=encode_text(text), stream="stderr", exit_code=CLAP_EXIT
    )


def clap_node_usage(name: str, node: CommandSpec) -> str:
    """A clap node's ``Usage:`` line, the one its help, its man page and
    its refusals all show: the verb slot ``[COMMAND]`` where the root's
    verb may be left out (an ``OptionalCommandRoot``) and clap's
    ``<COMMAND>`` everywhere else.

    Args:
        name (str): display path walked so far.
        node (CommandSpec): the node.
    """
    style = UsageStyle.CLAP
    usage = usage_line(
        name, listed_node(node, style), subcommand_rows(node), style
    )
    if isinstance(node, OptionalCommandRoot):
        return usage.replace("<COMMAND>", "[COMMAND]")
    return usage


def _unknown_verb(
    head: str, name: str, word: str, node: CommandSpec, style: UsageStyle
) -> WalkResult:
    """The refusal of a word that names no subcommand.

    git's wording with the group path in the noun, or clap's own under
    its style, whose usage line is the group's as its help shows it.

    Args:
        head (str): installed head word ("gws").
        name (str): display path walked so far ("gws gmail").
        word (str): the word that matched no subcommand.
        node (CommandSpec): the group being walked.
        style (UsageStyle): the root's dialect.
    """
    if style is UsageStyle.CLICK:
        text = click_unknown(name, node, word, command=True)
        return WalkResult(
            output=encode_text(text), stream="stderr", exit_code=CLICK_EXIT
        )
    if style is UsageStyle.CLAP:
        message = f"error: unrecognized subcommand '{word}'"
        return WalkResult(
            output=encode_text(
                clap_group_refusal(clap_node_usage(name, node), message)
            ),
            stream="stderr",
            exit_code=CLAP_EXIT,
        )
    text = f"{head}: '{word}' is not a {name} command. See '{name} --help'.\n"
    return WalkResult(output=encode_text(text), stream="stderr", exit_code=1)


class _Taken(NamedTuple):
    """A group option's value as the walk took it.

    Args:
        dest (str): the option's dest.
        value (str): the value as typed.
        slot (int): the argv position it stands in; the option word's
            own for an attached value.
    """

    dest: str
    value: str
    slot: int


def _record_bool(flags: WalkFlagBag, cs: CompiledSpec, spelling: str) -> None:
    """Record a boolean occurrence under its canonical dashed spelling.

    Args:
        flags (WalkFlagBag): accumulated group flags.
        cs (CompiledSpec): the node's compiled tables.
        spelling (str): dashed spelling as typed.
    """
    dest = cs.dest_of(spelling)
    if dest in cs.count_dests:
        prev = flags.get(dest)
        flags[dest] = prev + 1 if isinstance(prev, int) else 1
    else:
        flags[dest] = True


def _record_value(
    flags: WalkFlagBag,
    cs: CompiledSpec,
    spelling: str,
    value: str,
    taken: list[_Taken],
    slot: int,
) -> None:
    """Record a value occurrence under its canonical dashed spelling.

    Directory changes are resolved in occurrence order by
    ``_resolve_group_paths`` after the node has been scanned.

    Args:
        flags (WalkFlagBag): accumulated group flags.
        cs (CompiledSpec): the node's compiled tables.
        spelling (str): dashed spelling as typed.
        value (str): the flag's value.
        taken (list[_Taken]): every value taken so far, in order.
        slot (int): the argv position this value stands in.
    """
    dest = cs.dest_of(spelling)
    taken.append(_Taken(dest, value, slot))
    if dest in cs.multiple_dests:
        prev = flags.get(dest)
        if isinstance(prev, list):
            flags[dest] = [*prev, value]
        else:
            flags[dest] = [value]
    else:
        flags[dest] = value


def _record_values(
    flags: WalkFlagBag,
    cs: CompiledSpec,
    spelling: str,
    values: Sequence[str],
    taken: list[_Taken],
    at: Sequence[int],
) -> None:
    """Store one fixed-width occurrence, extending only repeatable values."""
    dest = cs.dest_of(spelling)
    taken.extend(
        _Taken(dest, value, slot)
        for value, slot in zip(values, at, strict=True)
    )
    previous = flags.get(dest)
    flags[dest] = (
        [*previous, *values]
        if dest in cs.multiple_dests and isinstance(previous, list)
        else list(values)
    )


def _clap_repeat(
    name: str,
    node: CommandSpec,
    cs: CompiledSpec,
    seen: set[str] | None,
    spelling: str,
) -> WalkResult | None:
    if seen is None:
        return None
    dest = cs.dest_of(spelling)
    if dest in cs.multiple_dests or dest in cs.count_dests:
        return None
    if dest not in seen:
        seen.add(dest)
        return None
    opt = next(opt for opt in cs.options if spelling in opt.names)
    return _usage_error(
        name,
        node,
        f"error: the argument '{clap_option(opt)}' cannot be used multiple times",
        UsageStyle.CLAP,
    )


def _match_short(
    name: str,
    node: CommandSpec,
    cs: CompiledSpec,
    flags: WalkFlagBag,
    token: str,
    following: Sequence[str],
    style: UsageStyle,
    taken: list[_Taken],
    at: int,
    seen: set[str] | None,
) -> tuple[int, WalkResult | None] | None:
    """Match a complete short spelling before splitting a short cluster."""
    for vf in cs.attach_spellings:
        if token.startswith(vf) and len(token) > len(vf):
            _record_value(flags, cs, vf, token[len(vf) :], taken, at)
            return 1, _clap_repeat(name, node, cs, seen, vf)
    for vf in cs.value_spellings:
        if token == vf or token.startswith(vf):
            attached = token[len(vf) :]
            arity = cs.nargs_by_dest.get(cs.dest_of(vf))
            remaining = (arity if arity is not None else 1) - bool(attached)
            if len(following) < remaining:
                return 0, _usage_error(
                    name,
                    node,
                    f"error: option '{vf}' requires a value",
                    style,
                    missing=vf,
                )
            values = ([attached] if attached else []) + list(
                following[:remaining]
            )
            where = ([at] if attached else []) + list(
                range(at + 1, at + 1 + remaining)
            )
            if arity is not None:
                _record_values(flags, cs, vf, values, taken, where)
            else:
                _record_value(flags, cs, vf, values[0], taken, where[0])
            return remaining + 1, _clap_repeat(name, node, cs, seen, vf)
    if token in cs.bool_spellings:
        if token in cs.detached_optional_spellings and _optional_value(
            following[0] if following else None
        ):
            _record_value(flags, cs, token, following[0], taken, at + 1)
            return 2, _clap_repeat(name, node, cs, seen, token)
        _record_bool(flags, cs, token)
        return 1, _clap_repeat(name, node, cs, seen, token)
    return None


def _lead_words(
    lead: Sequence[str],
    verbs: Sequence[int],
    taken: Sequence[_Taken],
    paths: Mapping[int, PathSpec],
) -> tuple[WalkWord, ...]:
    """What each word a walk consumed before its leaf is.

    A verb is a SUBCOMMAND, a value standing as its own word a VALUE
    (``-x`` in ``-C -x``), and any other word an option, which names
    itself as typed when it carries its value (``-Cb``, ``--file=x``).

    Args:
        lead (Sequence[str]): the consumed words.
        verbs (Sequence[int]): where each verb stands among them.
        taken (Sequence[_Taken]): every value taken, in order.
        paths (Mapping[int, PathSpec]): each PATH value's path by the
            position it stands in.
    """
    words = [WalkWord(WordKind.OPTION) for _ in lead]
    for at in verbs:
        words[at] = WalkWord(WordKind.SUBCOMMAND)
    for t in taken:
        word = lead[t.slot]
        if word == t.value:
            words[t.slot] = WalkWord(WordKind.VALUE, path=paths.get(t.slot))
        else:
            option = (
                word[: len(word) - len(t.value)]
                if t.value and word.endswith(t.value)
                else word
            )
            words[t.slot] = WalkWord(
                WordKind.OPTION, option.removesuffix("="), paths.get(t.slot)
            )
    return tuple(words)


def _expand_group_long(
    node: CommandSpec, cs: CompiledSpec, spelling: str
) -> tuple[str, ...]:
    """Prefix-expand a long spelling at a group level.

    The declared tables match first; the injected ``--help`` joins the
    candidate pool when the node does not declare its own, because it is
    a registered option everywhere else (argparse and getopt_long both
    expand ``--hel`` to it).

    Args:
        node (CommandSpec): the group node being parsed.
        cs (CompiledSpec): the node's compiled tables.
        spelling (str): the typed long spelling, without any ``=value``.
    """
    candidates = expand_long(cs, spelling)
    if (
        node.add_help
        and "--help".startswith(spelling)
        and len(spelling) > 2
        and "--help" not in candidates
        and "--help" not in cs.dest
    ):
        candidates = candidates + ("--help",)
    return candidates


def _resolve_group_paths(
    cs: CompiledSpec,
    flags: WalkFlagBag,
    cwd: str,
    bases: list[PathSpec],
    taken: Sequence[_Taken],
    paths: dict[int, PathSpec],
) -> None:
    """Resolve PATH-typed group values against the working directory.

    A group option declared ``type="path"`` has to mean what it means on
    a leaf, or the type is a lie at exactly one level of the tree. The
    flat parser resolves PATH values right after defaults land, so a
    ``-C`` that defaults to ``"."`` becomes the session cwd and a
    relative ``-C build`` becomes absolute; do the same here rather than
    handing a leaf a raw relative string it has no cwd to interpret.

    Keep the typed spelling and its walk verdict, just as leaf PATH
    values do. The operand base resolves first; other path options are
    relative to it, including environment-supplied values. Each typed
    value's path is also kept by the argv position it stands in.

    Args:
        cs (CompiledSpec): the node's compiled tables.
        flags (WalkFlagBag): accumulated group flags, updated in place.
        cwd (str): current working directory.
        bases (list[PathSpec]): ordered directory changes to validate.
        taken (Sequence[_Taken]): every value taken so far, in order.
        paths (dict[int, PathSpec]): each typed value's path by its
            position, updated in place.
    """
    base: str | PathSpec = cwd
    typed = [(t.dest, t.value, t.slot) for t in taken]
    if cs.base_dest is not None:
        value = flags.get(cs.base_dest)
        if isinstance(value, str):
            values: list[tuple[str, int | None]] = [
                (word, slot)
                for name, word, slot in typed
                if name == cs.base_dest
            ]
            scope = PathSpec.from_str_path(".", cwd=cwd)
            for word, slot in values or [(value, None)]:
                scope = PathSpec.from_str_path(word or ".", cwd=scope)
                if slot is None or slot not in paths:
                    bases.append(scope)
                if slot is not None:
                    paths[slot] = scope
            flags[cs.base_dest] = scope
            base = scope
    resolved: dict[str, list[PathSpec | str]] = {}
    for name, word, slot in typed:
        if name == cs.base_dest or cs.kind_by_dest.get(name) != "path":
            continue
        done = resolved.setdefault(name, [])
        value_types = cs.value_types_by_dest.get(name, ("path",))
        if value_types[len(done) % len(value_types)] != "path":
            done.append(word)
            continue
        if slot not in paths:
            paths[slot] = PathSpec.from_str_path(word, cwd=base)
        done.append(paths[slot])
    for dest, kind in cs.kind_by_dest.items():
        if kind != "path" or dest not in flags or dest == cs.base_dest:
            continue
        value = flags[dest]
        kept = resolved.get(dest)
        if isinstance(value, list):
            value_types = cs.value_types_by_dest.get(dest, ("path",))
            flags[dest] = (
                kept
                if kept is not None and len(kept) == len(value)
                else [
                    PathSpec.from_str_path(part, cwd=base)
                    if value_types[index % len(value_types)] == "path"
                    and isinstance(part, str)
                    else part
                    for index, part in enumerate(value)
                ]
            )
        elif kept:
            flags[dest] = kept[-1]
        elif isinstance(value, str):
            flags[dest] = PathSpec.from_str_path(value, cwd=base)


def _finish_node(
    name: str,
    node: CommandSpec,
    cs: CompiledSpec,
    flags: WalkFlagBag,
    cwd: str,
    style: UsageStyle,
    bases: list[PathSpec],
    taken: Sequence[_Taken],
    paths: dict[int, PathSpec],
    present: list[str],
    env: Mapping[str, str] | None = None,
    defer_env: bool = False,
) -> WalkResult | None:
    """Apply a node's declarative option rules after its scan.

    The environment lands first, then defaults, then PATH values
    resolve and choices and required are enforced, the same order the
    flat parser uses (parser.py): an option's declared variable
    outranks its default, yields to anything the line typed, and gets
    the same coercion, choices test and required credit a typed value
    does. Returns a rendered refusal or None when the node is
    satisfied.

    Args:
        name (str): display path walked so far.
        node (CommandSpec): the group node just scanned.
        cs (CompiledSpec): the node's compiled tables.
        flags (WalkFlagBag): accumulated group flags.
        cwd (str): current working directory, for PATH values.
        style (UsageStyle): the root's dialect, for any refusal.
        bases (list[PathSpec]): ordered directory changes to validate.
        taken (Sequence[_Taken]): every value taken so far, in order.
        paths (dict[int, PathSpec]): each typed PATH value's path by its
            position, updated in place.
        present (list[str]): the group dests the line carries, typed or
            filled from the environment, appended to in place.
        env (Mapping[str, str] | None): session environment for
            ``Argument.env`` fallbacks, None outside a session.
        defer_env (bool): leave absent env-backed requirements for the
            selected invocation's normal validation.
    """
    own = set(cs.dest.values())
    present.extend(d for d in flags if d in own and d not in present)
    for dest, variable in cs.env_by_dest.items():
        if dest in flags:
            continue
        supplied = env.get(variable) if env else None
        if not supplied:
            continue
        present.append(dest)
        if dest in cs.multiple_dests:
            flags[dest] = [supplied]
        else:
            flags[dest] = supplied
    for dest, default in cs.defaults.items():
        if dest not in flags:
            if dest in cs.multiple_dests:
                flags[dest] = [default]
            else:
                flags[dest] = default
    _resolve_group_paths(cs, flags, cwd, bases, taken, paths)
    # Numeric-typed values before choices, argparse's order; wording is
    # git's parse-options refusal (`--depth` on a non-integer), one
    # phrase for int and float alike.
    for dests, pattern in (
        (cs.int_dests, INT_VALUE),
        (cs.float_dests, FLOAT_VALUE),
    ):
        for dest in dests:
            value = flags.get(dest)
            candidates = (
                value
                if isinstance(value, list)
                else ([value] if isinstance(value, str) else [])
            )
            for part in candidates:
                if isinstance(part, str) and not pattern.match(part):
                    return _usage_error(
                        name,
                        node,
                        f"error: option '{dest}' expects a numerical value",
                        style,
                    )
    for dest, allowed in cs.choices_by_dest.items():
        value = flags.get(dest)
        candidates = (
            value
            if isinstance(value, list)
            else ([value] if isinstance(value, (str, PathSpec)) else [])
        )
        for part in candidates:
            choice = part.virtual if isinstance(part, PathSpec) else part
            if choice not in allowed:
                return _usage_error(
                    name,
                    node,
                    f"error: invalid argument '{choice}' for '{dest}'",
                    style,
                )
    for dest in cs.required_dests:
        if dest not in flags and not (defer_env and dest in cs.env_by_dest):
            return _usage_error(
                name, node, f"error: option '{dest}' is required", style
            )
    return None


def _names_trigger(word: str, name: str) -> bool:
    """Whether a word names a default command's trigger: ``--name`` or
    ``--name=...``, or the bare ``-n`` of the name's first letter.

    Args:
        word (str): a word of the line.
        name (str): the trigger, without dashes.
    """
    spelling = word.split("=", 1)[0]
    if spelling.startswith("--"):
        return spelling[2:] == name
    return spelling.startswith("-") and spelling.lstrip("-") == name[:1]


def walk(
    head: str,
    spec: CommandSpec,
    argv: Sequence[str],
    cwd: str = "/",
    env: Mapping[str, str] | None = None,
    defer_env: bool = False,
) -> WalkResult:
    """Resolve one command line against a CLI tree.

    Each level consumes its own options in POSIX order (stop at the
    first non-option word, which names the subcommand), so
    `git -C <path> status` shapes parse the way a terminal user expects.
    Behavior is pinned to git (docker, git 2.47.3): bare group prints
    its usage to stdout and exits 1, `--help` prints the same to stdout
    and exits 0, an unknown verb refuses on stderr with exit 1, and
    group-level option errors refuse on stderr with exit 129. The leaf's
    own argv is not parsed here; it rides the ordinary spec machinery.

    Args:
        head (str): installed head word, used in every rendering so a
            renamed install prints its own name.
        spec (CommandSpec): the root of the tree.
        argv (Sequence[str]): the words after the head.
        cwd (str): working directory for PATH-typed group values, so a
            group option resolves the way a leaf option does.
        env (Mapping[str, str] | None): session environment, so a group
            option declaring ``Argument.env`` fills at its own level
            exactly as a leaf one does in the flat parser.
        defer_env (bool): identify a mount invocation before its managed
            environment is fetched; normal execution leaves this False.
    """
    node = spec
    # Read once off the root and never off a node: a program answers in
    # one voice at every level, so a subcommand cannot pick its own.
    style = spec.usage_style
    gh = style is UsageStyle.COBRA and spec.name == "gh"
    path: tuple[str, ...] = ()
    positions: tuple[int, ...] = ()
    flags: WalkFlagBag = WalkFlagBag()
    bases: list[PathSpec] = []
    taken: list[_Taken] = []
    paths: dict[int, PathSpec] = {}
    present: list[str] = []
    i = 0

    if isinstance(spec, HelpCommandRoot) and argv:
        help_flags = ("--help", "-h", "-?")
        if argv[0] in help_flags:
            argv = ("help", *argv[1:])
        elif len(argv) > 1 and argv[1] in help_flags:
            argv = ("help", argv[0], *argv[2:])
        elif (child := find_child(spec, argv[0])) and child.name != "help":
            value_options = compile_spec(child).long_value_spellings
            expecting_value = False
            for word in argv[1:]:
                if word == "--":
                    break
                if expecting_value:
                    expecting_value = False
                    continue
                if word in help_flags:
                    return WalkResult(
                        output=encode_text(spec.format_help(head, child))
                    )
                expecting_value = word in value_options

    if (
        isinstance(spec, DefaultCommandRoot)
        and spec.subcommands
        and argv
        and argv[0].startswith("-")
        and any(
            _names_trigger(word, name)
            for word in argv
            for name in spec.triggers
        )
    ):
        node = spec.subcommands[0]
        path = (node.name,)

    while True:
        # A script node terminates the walk exactly like an fn leaf:
        # its remaining argv rides the ordinary spec machinery for
        # validation, then passes to the program verbatim.
        if not node.subcommands:
            if (
                gh
                and "--repo" in flags
                and "--repo" not in compile_spec(node).dest
            ):
                repo_flag = next(
                    (
                        word
                        for word in argv[:i]
                        if word.startswith(("-R", "--repo"))
                    ),
                    "--repo",
                )
                return _usage_error(
                    " ".join((head, *path)),
                    node,
                    "unknown option: --repo",
                    style,
                    token=repo_flag,
                )
            flags.occurrences = [(t.dest, t.value) for t in taken]
            return WalkResult(
                leaf=node,
                path=path,
                words=_lead_words(argv[:i], positions, taken, paths),
                group_flags=flags,
                present=tuple(present),
                operand_bases=tuple(bases),
                argv=tuple(argv[i:]),
            )
        name = " ".join((head,) + path)
        cs = compile_spec(GH_GROUP if gh and not node.arguments else node)
        # A global flag may occur once at each level of a clap command.
        seen: set[str] | None = set() if style is UsageStyle.CLAP else None
        start = i
        descended = False
        options_ended = False
        while i < len(argv):
            token = argv[i]
            if (
                not options_ended
                and node is spec
                and token in ("--version", "-V")
                and any(
                    (arg is VERSION_OPTION or arg is CLAP_VERSION_OPTION)
                    and token in arg.names
                    for arg in spec.arguments
                )
            ):
                return WalkResult(
                    output=encode_text(
                        f"{head} version {__version__} (Mirage)\n"
                    )
                )
            alias = (
                find_child(node, token)
                if (
                    not options_ended
                    and token.startswith("-")
                    and token not in cs.dest
                    and token != "--help"
                )
                else None
            )
            if alias is not None and token in alias.aliases:
                refused = _finish_node(
                    name,
                    node,
                    cs,
                    flags,
                    cwd,
                    style,
                    bases,
                    taken,
                    paths,
                    present,
                    env,
                    defer_env,
                )
                if refused is not None:
                    return refused
                node = alias
                path = path + (alias.name,)
                positions = positions + (i,)
                i += 1
                descended = True
                break
            if (
                not options_ended
                and token == "-h"
                and node.add_help
                and style
                in (
                    UsageStyle.ARGPARSE,
                    UsageStyle.CLICK,
                    UsageStyle.CLAP,
                    UsageStyle.COBRA,
                    UsageStyle.POPPLER,
                    UsageStyle.COMMANDER,
                )
                and "-h" not in cs.dest
            ):
                return WalkResult(
                    output=encode_text(
                        node_help(
                            name,
                            node,
                            style,
                        )
                    )
                )
            if not options_ended and token == "--":
                if style is UsageStyle.GIT and not path:
                    return _usage_error(
                        name, node, "unknown option: --", style, token
                    )
                options_ended = True
                i += 1
                continue
            if not options_ended and token.startswith("--"):
                spelling, eq, attached = token.partition("=")
                # getopt_long: an exact spelling wins; otherwise a unique
                # prefix expands (git status --porcel) and an ambiguous
                # one is refused with every possibility (git wording).
                if spelling not in cs.dest and spelling != "--help":
                    candidates = (
                        _expand_group_long(node, cs, spelling)
                        if node.allow_abbrev
                        and style
                        not in (
                            UsageStyle.CLAP,
                            UsageStyle.COBRA,
                            UsageStyle.COMMANDER,
                        )
                        else ()
                    )
                    if len(candidates) == 1:
                        spelling = candidates[0]
                    elif len(candidates) > 1:
                        possible = " or ".join(candidates)
                        return _usage_error(
                            name,
                            node,
                            f"error: ambiguous option: {spelling[2:]} "
                            f"(could be {possible})",
                            style,
                        )
                # Optional-value longs sit in BOTH long_bool_spellings and
                # long_optional_spellings, so the optional test runs first
                # or --color=auto would be refused as taking no value.
                if spelling in cs.long_optional_spellings:
                    if eq:
                        _record_value(flags, cs, spelling, attached, taken, i)
                    elif (
                        spelling in cs.detached_optional_spellings
                        and _optional_value(
                            argv[i + 1] if i + 1 < len(argv) else None
                        )
                    ):
                        i += 1
                        _record_value(flags, cs, spelling, argv[i], taken, i)
                    else:
                        _record_bool(flags, cs, spelling)
                elif spelling in cs.long_bool_spellings:
                    if eq and style is UsageStyle.CLAP:
                        return _clap_value(name, node, argv, start, i)
                    if eq:
                        return _usage_error(
                            name,
                            node,
                            f"error: option '{spelling}' takes no value",
                            style,
                            token=token
                            if style is UsageStyle.COMMANDER
                            else None,
                        )
                    _record_bool(flags, cs, spelling)
                elif spelling in cs.long_value_spellings:
                    arity = cs.nargs_by_dest.get(cs.dest_of(spelling))
                    if arity == 1 and eq:
                        _record_values(
                            flags, cs, spelling, [attached], taken, [i]
                        )
                    elif arity is not None:
                        if eq:
                            return _usage_error(
                                name,
                                node,
                                f"unknown option: {token}",
                                style,
                                token=token,
                            )
                        if i + arity >= len(argv):
                            return _usage_error(
                                name,
                                node,
                                f"error: option '{spelling}' requires a value",
                                style,
                                missing=spelling,
                            )
                        _record_values(
                            flags,
                            cs,
                            spelling,
                            argv[i + 1 : i + 1 + arity],
                            taken,
                            range(i + 1, i + 1 + arity),
                        )
                        i += arity
                    elif eq:
                        _record_value(flags, cs, spelling, attached, taken, i)
                    elif i + 1 < len(argv):
                        i += 1
                        _record_value(flags, cs, spelling, argv[i], taken, i)
                    else:
                        return _usage_error(
                            name,
                            node,
                            f"error: option '{spelling}' requires a value",
                            style,
                            missing=spelling,
                        )
                elif spelling == "--help" and node.add_help:
                    if eq and style is UsageStyle.CLAP:
                        return _clap_value(name, node, argv, start, i)
                    if eq:
                        return _usage_error(
                            name,
                            node,
                            f"error: option '{spelling}' takes no value",
                            style,
                            token=token
                            if style is UsageStyle.COMMANDER
                            else None,
                        )
                    return WalkResult(
                        output=encode_text(
                            node_help(
                                name,
                                node,
                                style,
                            )
                        )
                    )
                else:
                    return _usage_error(
                        name,
                        node,
                        f"unknown option: {spelling}",
                        style,
                        token=token if style is UsageStyle.GIT else spelling,
                    )
                repeated = _clap_repeat(name, node, cs, seen, spelling)
                if repeated is not None:
                    return repeated
                i += 1
                continue
            if not options_ended and token.startswith("-") and token != "-":
                # Declared multi-char shorts (find-style -name) match the
                # whole token before any cluster splitting, longest first,
                # the same precedence the flat parser uses.
                whole = _match_short(
                    name,
                    node,
                    cs,
                    flags,
                    token,
                    argv[i + 1 :],
                    style,
                    taken,
                    i,
                    seen,
                )
                if whole is not None:
                    consumed, refused = whole
                    if refused is not None:
                        return refused
                    i += consumed
                    continue
                j = 1
                error = None
                unknown = None
                missing = None
                while j < len(token):
                    spelling = f"-{token[j]}"
                    if spelling in cs.dest:
                        repeated = _clap_repeat(name, node, cs, seen, spelling)
                        if repeated is not None:
                            return repeated
                    rest = token[j + 1 :]
                    optional = spelling in cs.detached_optional_spellings
                    attached_optional = spelling in cs.attach_spellings
                    if (
                        spelling in cs.bool_spellings
                        and not optional
                        and not (attached_optional and rest)
                    ):
                        _record_bool(flags, cs, spelling)
                        j += 1
                    elif spelling in cs.dest:
                        if (
                            optional
                            and not rest
                            and not _optional_value(
                                argv[i + 1] if i + 1 < len(argv) else None
                            )
                        ):
                            _record_bool(flags, cs, spelling)
                            break
                        arity = cs.nargs_by_dest.get(cs.dest_of(spelling))
                        remaining = (arity if arity is not None else 1) - bool(
                            rest
                        )
                        if i + remaining >= len(argv):
                            error = (
                                f"error: option '{spelling}' requires a value"
                            )
                            missing = spelling
                            break
                        values = ([rest] if rest else []) + list(
                            argv[i + 1 : i + remaining + 1]
                        )
                        where = ([i] if rest else []) + list(
                            range(i + 1, i + remaining + 1)
                        )
                        if arity is not None:
                            _record_values(
                                flags, cs, spelling, values, taken, where
                            )
                        else:
                            _record_value(
                                flags, cs, spelling, values[0], taken, where[0]
                            )
                        i += remaining
                        break
                    else:
                        error = f"unknown option: {spelling}"
                        unknown = spelling
                        break
                if error is not None:
                    return _usage_error(
                        name,
                        node,
                        error,
                        style,
                        token=unknown,
                        missing=missing,
                    )
                i += 1
                continue
            refused = _finish_node(
                name,
                node,
                cs,
                flags,
                cwd,
                style,
                bases,
                taken,
                paths,
                present,
                env,
                defer_env,
            )
            if refused is not None:
                return refused
            # An alias resolves to its canonical node; the path records
            # the canonical name (argparse prog attribution: errors under
            # `gws co` render as `gws checkout`).
            child = None if token.startswith("-") else find_child(node, token)
            if child is None:
                if (
                    style
                    in (
                        UsageStyle.CLAP,
                        UsageStyle.COBRA,
                        UsageStyle.COMMANDER,
                    )
                    and token == "help"
                    and not options_ended
                ):
                    topic = find_node(node, argv[i + 1 :])
                    if topic is not None:
                        target, verbs = topic
                        return WalkResult(
                            output=encode_text(
                                node_help(
                                    " ".join((name, *verbs)), target, style
                                )
                            )
                        )
                if style is UsageStyle.COBRA:
                    text = cobra_refusal(
                        unknown_command(token, name, node), name, node
                    )
                    return WalkResult(
                        output=encode_text(text),
                        stream="stderr",
                        exit_code=COBRA_EXIT,
                    )
                if style is UsageStyle.COMMANDER:
                    return _commander_excess(
                        name, node, cs, argv[i:], options_ended
                    )
                return _unknown_verb(head, name, token, node, style)
            node = child
            path = path + (child.name,)
            positions = positions + (i,)
            i += 1
            descended = True
            break
        if descended:
            continue
        refused = _finish_node(
            name,
            node,
            cs,
            flags,
            cwd,
            style,
            bases,
            taken,
            paths,
            present,
            env,
            defer_env,
        )
        if refused is not None:
            return refused
        # Slack's method operand is a subcommand so each method gets
        # its own policy. Omitting it still gets the operand diagnostic.
        if (
            style is UsageStyle.COBRA
            and spec.name == "slack"
            and path == ("api",)
        ):
            return WalkResult(
                output=b"requires at least 1 arg(s), only received 0\n",
                stream="stderr",
                exit_code=COBRA_EXIT,
            )
        clap_group = style is UsageStyle.CLAP and not isinstance(
            node, OptionalCommandRoot
        )
        return WalkResult(
            output=encode_text(
                node_help(
                    name,
                    node,
                    style,
                )
            ),
            stream="stderr" if clap_group else "stdout",
            exit_code=(
                CLAP_EXIT
                if clap_group
                else 0
                if style is UsageStyle.COBRA or style is UsageStyle.CLAP
                else 1
            ),
        )
