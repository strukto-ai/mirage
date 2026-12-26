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

from __future__ import annotations

from collections.abc import Mapping
from typing import TypedDict

from mirage.execution.process.config import ProcessPermissions
from mirage.policy.errors import PolicyError
from mirage.policy.match.grammar import unread_names
from mirage.policy.profile import (
    CompiledProfile,
    PathsBlock,
    ProfileMount,
    ProfilePolicies,
    ProfileSetup,
    SessionProfile,
    VarsBlock,
    compile_program,
)
from mirage.policy.types import (
    AdmissionRules,
    Grammar,
    HideReason,
    ProfileScript,
    ProfileScripts,
    ScopedTree,
)
from mirage.rs.document import from_units, units
from mirage.rs.errors import StreamRefusal
from mirage.rs.policy import (
    Wire,
    admission_matcher,
    visibility_from,
)
from mirage.types import MountMode, ShowEntry, weaker_mode
from mirage.workspace.session.constants import DEFAULT_PROFILE
from mirage.workspace.session.session import SessionState, vars_from_entries
from mirage.workspace.session.shell_dirs import set_cwd
from mirage.workspace.session.validate import normalize_tree


def resolve_profile(
    profiles: Mapping[str, SessionProfile],
    profile: str | SessionProfile | None,
) -> SessionProfile | None:
    """The profile a session is created from.

    A name is looked up as written; a profile object is itself; None
    picks ``profiles.default`` when the workspace defines one and
    leaves the session unrestricted otherwise. There is no inheritance
    chain: a profile is the whole document, so nothing is assembled from
    somewhere else before it is read.

    Args:
        profiles (Mapping[str, SessionProfile]): the workspace's named
            profiles.
        profile (str | SessionProfile | None): what ``create_session``
            was given.

    Raises:
        PolicyError: the name is not a profile the workspace defines.
    """
    if profile is None:
        return profiles.get(DEFAULT_PROFILE)
    if not isinstance(profile, str):
        return profile
    if profile not in profiles:
        raise PolicyError(f"unknown profile {profile!r}")
    return profiles[profile]


def _paths_wire(block: PathsBlock | None) -> Wire | None:
    if block is None:
        return None
    return {
        "hide": [units(v) for v in block.hide],
        "show": [
            {
                "path": units(entry.path),
                "mode": entry.mode,
            }
            for entry in block.show
        ],
        "reasons": [
            {
                "patterns": [units(v) for v in group.patterns],
                "reason": units(group.reason),
            }
            for group in block.reasons
        ],
    }


def _profile_wire(profile: SessionProfile) -> Wire:
    return {
        "paths": _paths_wire(profile.paths),
        "vars": None
        if profile.vars is None
        else [units(v) for v in profile.vars.hide],
        "mounts": None
        if profile.mounts is None
        else [
            {
                "prefix": units(prefix),
                "mode": entry.mode,
                "paths": _paths_wire(entry.paths),
            }
            for prefix, entry in profile.mounts.items()
        ],
    }


class _ReasonReply(TypedDict):
    patterns: list[list[int]]
    reason: list[int]


class _ShowReply(TypedDict):
    path: list[int]
    mode: str | None


class _PathsReply(TypedDict):
    hide: list[list[int]]
    show: list[_ShowReply]
    reasons: list[_ReasonReply]


class _MountReply(TypedDict):
    prefix: list[int]
    mode: str | None
    paths: _PathsReply | None


class _ProfileReply(TypedDict):
    paths: _PathsReply | None
    vars: list[list[int]] | None
    mounts: list[_MountReply] | None


class _PlanReply(TypedDict):
    visibility: Wire
    mount_modes: list[tuple[list[int], str]]
    hide_reasons: list[_ReasonReply]


def _reason_from(value: _ReasonReply) -> HideReason:
    return HideReason(
        patterns=tuple(from_units(v) for v in value["patterns"]),
        reason=from_units(value["reason"]),
    )


def _paths_from(value: _PathsReply | None) -> PathsBlock | None:
    if value is None:
        return None
    return PathsBlock(
        hide=tuple(from_units(v) for v in value["hide"]),
        show=tuple(
            ShowEntry(
                path=from_units(entry["path"]),
                mode=None
                if entry["mode"] is None
                else MountMode(entry["mode"]),
            )
            for entry in value["show"]
        ),
        reasons=tuple(_reason_from(v) for v in value["reasons"]),
    )


def _profile_fields(
    value: _ProfileReply, base: SessionProfile
) -> tuple[
    PathsBlock | None,
    VarsBlock | None,
    dict[str, ProfileMount] | None,
]:
    mounts = None
    if value["mounts"] is not None:
        mounts = {}
        for mount in value["mounts"]:
            prefix = from_units(mount["prefix"])
            held = (base.mounts or {}).get(prefix)
            mounts[prefix] = ProfileMount(
                mode=None
                if mount["mode"] is None
                else MountMode(mount["mode"]),
                commands=held.commands if held is not None else None,
                paths=_paths_from(mount["paths"]),
            )
    return (
        _paths_from(value["paths"]),
        VarsBlock(hide=tuple(from_units(v) for v in value["vars"]))
        if value["vars"] is not None
        else None,
        mounts,
    )


def _restrict_matching(
    base: SessionProfile | None, inline: SessionProfile | None
) -> _ProfileReply | None:
    try:
        restricted: _ProfileReply | None = admission_matcher(None).ask(
            "restrict",
            base=_profile_wire(base) if base is not None else None,
            inline=_profile_wire(inline) if inline is not None else None,
        )
    except StreamRefusal as exc:
        raise PolicyError(exc.message) from exc
    return restricted


def _compile_plan(profile: SessionProfile) -> _PlanReply:
    plan: _PlanReply = admission_matcher(None).ask(
        "compile", profile=_profile_wire(profile)
    )
    return plan


def with_inline(
    base: SessionProfile | None,
    inline: SessionProfile | None,
    workspace_processes: ProcessPermissions | None = None,
) -> SessionProfile | None:
    """A profile with the inline document of one ``create_session`` added.

    The one rule about combining two documents: an inline document may
    add command trees and hides, never a show entry and never a script,
    and that holds even when there is no profile to add to. Modes take
    the weaker of the two, ``cwd`` and ``env`` are the inline document's
    when it states them (they are session presets, not permissions).
    Either side None returns the other unchanged; the profile's policy
    survives the merge, since the inline document can only add rules
    beside it.

    The result carries the base's command trees only. A tree cannot
    absorb another without changing what it means, so the inline
    document's trees are judged beside the base's (``command_rules``
    reads both documents).

    Args:
        base (SessionProfile | None): the resolved profile.
        inline (SessionProfile | None): what ``create_session`` added.
        workspace_processes (ProcessPermissions | None): the workspace's
            ``processes``, which an inline block narrows where the
            profile states none.

    Raises:
        PolicyError: the inline document states a show entry or a
            script.
    """
    if inline is None:
        return base
    value = _restrict_matching(base, inline)
    if inline.command_limits is not None:
        raise PolicyError(
            "command_limits belong on the profile, not inline permissions"
        )
    if inline.network is not None:
        raise PolicyError(
            "network belongs on the profile, not inline permissions"
        )
    if inline.policy is not None:
        raise PolicyError(
            "inline permissions may add command rules and hides, "
            "not a policy; state one on the profile"
        )
    processes = base.processes if base is not None else None
    if inline.processes is not None:
        processes = ProcessPermissions.layered(
            (processes, workspace_processes)
        ).restrict(inline.processes)
    if base is None:
        return (
            inline
            if inline.processes is None
            else inline.model_copy(update={"processes": processes})
        )
    assert value is not None
    paths, variables, mounts = _profile_fields(value, base)
    env = (
        None
        if base.env is None and inline.env is None
        else {**(base.env or {}), **(inline.env or {})}
    )
    return SessionProfile(
        cwd=inline.cwd if inline.cwd is not None else base.cwd,
        env=env,
        commands=base.commands,
        paths=paths,
        vars=variables,
        mounts=mounts,
        policy=base.policy,
        command_limits=base.command_limits,
        processes=processes,
        network=base.network,
    )


def compile_scripts(effective: SessionProfile, name: str) -> ProfileScripts:
    """The profile's policy programs by method, compiled onto the
    session.

    Args:
        effective (SessionProfile): the resolved profile.
        name (str): the profile's name, empty for a document passed
            without one; what a program reads as ``ctx["profile"]``.

    Raises:
        PolicyError: a program is still a path, which means it reached
            the workspace without passing the config loader that loads
            one.
    """
    compiled: dict[str, tuple[ProfileScript, ...]] = {}
    for method, programs in (effective.policy or {}).items():
        entries: list[ProfileScript] = []
        for program in programs:
            try:
                entries.append(compile_program(program, name))
            except ValueError as exc:
                raise PolicyError(f"profile {name!r} {exc}") from exc
        if entries:
            compiled[method] = tuple(entries)
    return compiled


def command_rules(
    base: SessionProfile | None,
    inline: SessionProfile | None,
    grammars: Mapping[str, Grammar],
    defer: bool = False,
) -> AdmissionRules | None:
    """A session's command trees: each document's top-level tree and
    each of its mounts' trees, every name checked against its command's
    grammar and held by its canonical name. None when no document states
    a tree.

    Args:
        base (SessionProfile | None): the profile.
        inline (SessionProfile | None): the inline document
            ``create_session`` adds.
        grammars (Mapping[str, Grammar]): each command's grammar by name.
        defer (bool): keep a command with no grammar as written, for a
            check made before every CLI is registered.

    Raises:
        PolicyError: a name does not fit its command's grammar.
    """
    trees: list[ScopedTree] = []
    for doc, stated in ((base, False), (inline, True)):
        if doc is None:
            continue
        if doc.commands is not None:
            tree = normalize_tree(doc.commands, grammars, "commands", defer)
            trees.append(ScopedTree(tree, "", stated))
        for prefix, entry in (doc.mounts or {}).items():
            if entry.commands is not None:
                where = f"mounts[{prefix}].commands"
                tree = normalize_tree(entry.commands, grammars, where, defer)
                trees.append(ScopedTree(tree, prefix, stated))
    if not trees:
        return None
    return AdmissionRules(tuple(trees), unread_names(trees, grammars))


def compile_profile(
    effective: SessionProfile | None,
    name: str | None = None,
    workspace_processes: ProcessPermissions | None = None,
    commands: AdmissionRules | None = None,
) -> CompiledProfile:
    """The session fields a profile compiles to.

    Args:
        effective (SessionProfile | None): the resolved profile with any
            inline document already added; None is an unrestricted
            session.
        name (str | None): the profile's name, empty for a document
            passed without one, None for no profile at all; carried onto
            its programs for ``ctx["profile"]``, for refusals to print,
            and onto the session as the user it runs as.
        workspace_processes (ProcessPermissions | None): the workspace's
            ``processes``, which the profile's overrides field by field.
        commands (AdmissionRules | None): the session's command trees,
            read off the profile and the inline document
            (``command_rules``).
    """
    processes = ProcessPermissions.layered(
        (
            effective.processes if effective is not None else None,
            workspace_processes,
        )
    )
    if effective is None:
        return CompiledProfile(
            policies=ProfilePolicies(processes=processes),
            profile=name,
        )
    value = _compile_plan(effective)
    return CompiledProfile(
        setup=ProfileSetup(
            env=dict(effective.env) if effective.env is not None else None,
            cwd=effective.cwd,
        ),
        visibility=visibility_from(value["visibility"], processes.list),
        policies=ProfilePolicies(
            mount_modes={
                from_units(prefix): MountMode(mode)
                for prefix, mode in value["mount_modes"]
            }
            or None,
            commands=commands,
            scripts=compile_scripts(effective, name or ""),
            command_limits=effective.command_limits,
            processes=processes,
            network=effective.network,
        ),
        hide_reasons=tuple(_reason_from(v) for v in value["hide_reasons"]),
        profile=name,
    )


def narrow(session: SessionState, compiled: CompiledProfile) -> None:
    """Stamp a compiled profile's narrowing onto a session.

    The fields no shell line can edit: the per-mount modes, hidden
    paths, show entries, hidden variables, hide reasons, the admission
    rules, the profile's policy, the profile's name. Applied at creation
    and again whenever a stored record could carry a stale copy (the
    default session after hydration), so the document, not the store,
    is what an agent runs under.

    Args:
        session (SessionState): the session to narrow.
        compiled (CompiledProfile): the effective profile.
    """
    policies = compiled.policies
    session.mount_modes = (
        dict(policies.mount_modes)
        if policies.mount_modes is not None
        else None
    )
    session.visibility = compiled.visibility
    session.hide_reasons = compiled.hide_reasons
    session.commands = policies.commands
    session.scripts = policies.scripts
    session.profile = compiled.profile
    session.command_limits = dict(policies.command_limits or {})
    session.processes = policies.processes
    session.network = policies.network


def narrowing_of(session: SessionState) -> CompiledProfile:
    """The narrowing a session holds, as the compiled profile ``narrow``
    stamps back unchanged: how a recorded session's restrictions land
    on another, the inline document and every later profile change kept.

    Args:
        session (SessionState): the session to read.
    """
    return CompiledProfile(
        visibility=session.visibility,
        policies=ProfilePolicies(
            mount_modes=session.mount_modes,
            commands=session.commands,
            scripts=session.scripts,
            command_limits=session.command_limits,
            processes=session.processes,
            network=session.network,
        ),
        hide_reasons=session.hide_reasons,
        profile=session.profile,
    )


def stricter_modes(
    a: Mapping[str, MountMode] | None, b: Mapping[str, MountMode] | None
) -> dict[str, MountMode] | None:
    """Two sets of per-mount caps held at once: every prefix either one
    caps, at the weaker mode, so the result is never wider than either.

    Args:
        a (Mapping[str, MountMode] | None): one session's caps, None
            for none.
        b (Mapping[str, MountMode] | None): the other session's caps.
    """
    if a is None or b is None:
        caps = a if b is None else b
        return None if caps is None else dict(caps)
    out = dict(a)
    for prefix, mode in b.items():
        held = out.get(prefix)
        out[prefix] = mode if held is None else weaker_mode(held, mode)
    return out


def apply_profile(session: SessionState, compiled: CompiledProfile) -> None:
    """Narrow a fresh session and seed its scratch state from the profile.

    A profile's env speaks the workspace ``env`` block's grammar, so a
    bare string is exported: seeding it plain left ``$TOKEN`` expanding
    while every command, CLI and guest runtime in the profiled session
    saw nothing, since all three read ``env_snapshot`` and that is the
    exported set. A managed entry lands as its pointer, fetched when a
    line names it. The cwd is where the session starts; both are the
    agent's to change afterwards, which is why hydration keeps the
    stored ones and re-stamps only :func:`narrow`.

    Args:
        session (SessionState): the session just created.
        compiled (CompiledProfile): the effective profile.
    """
    narrow(session, compiled)
    if compiled.setup.env:
        session.vars.update(vars_from_entries(compiled.setup.env))
    if compiled.setup.cwd is not None:
        set_cwd(session, compiled.setup.cwd)
