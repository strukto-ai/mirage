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

import functools
import posixpath
from collections.abc import Callable
from typing import Any, cast

from mirage.commands.builtin.utils.paths import entry_kind, walk_spelling
from mirage.context import Caller
from mirage.errors.fs import eacces
from mirage.io import OpReport
from mirage.policy.types import EntryGate
from mirage.rs.namespace import WHICH_DST, WHICH_PATH, WalkEvent, WalkEventRow
from mirage.rs.policy import visibility_config
from mirage.runtime.types import DispatchFn
from mirage.types import PathSpec
from mirage.utils.errors import CycleError
from mirage.workspace.dispatcher.call import Call, operands, walk_stat
from mirage.workspace.dispatcher.constants import (
    DESTINATION_OPS,
    POLICY_WRITE_OPS,
)
from mirage.workspace.dispatcher.walk_events import (
    WALK_OPS,
    apply_event,
    spelling,
)
from mirage.workspace.mount.namespace import Namespace


class PathWalk:
    """Walks the names of a call as the kernel walks a path: the links above
    each name before a ``..``, then the final name unless the op acts on the
    name itself.

    Args:
        namespace (Namespace): the mount table, links and attributes.
        dispatch (DispatchFn): the dispatcher itself.
    """

    def __init__(
        self,
        namespace: Namespace,
        dispatch: DispatchFn,
    ) -> None:
        self._namespace = namespace
        self._dispatch = dispatch

    async def walk(
        self,
        name: str,
        path: PathSpec,
        kwargs: dict[str, Any],
        rule_gate: EntryGate | None,
        report: OpReport | None,
        caller: Caller,
        fresh: bool = False,
    ) -> Call:
        """Walk the op's path, as the kernel does before a call sees it.

        Hidden paths answer before anything else can: the typed path is
        checked so a link inside hidden space cannot be followed out of
        it, a link that leads into hidden space answers as hidden under
        the name it was reached by, the followed path is re-checked
        (``follow``) so a visible link cannot lead in, and a rename's or
        a copy's destination is a create. Every
        link above the final name is then followed, whatever the op does
        with the name: command dispatch walks the operands it classifies,
        and this is the same walk for every other caller (a relative word
        ln resolves itself, ``ws.vfs``, a runtime's os.symlink), so a
        link made, read or removed under a linked directory lands in the
        directory the link names.

        Args:
            name (str): the dispatched op name.
            path (PathSpec): the path as the caller named it.
            kwargs (dict[str, Any]): the op's arguments; a rename's or a
                copy's ``dst`` is replaced by its walked spelling.
            rule_gate (EntryGate | None): the running command's gate.
            report (OpReport | None): the caller's report.
            caller (Caller): who makes the op.
            fresh (bool): whether the names the walk checks are asked of
                the backend past the mount's index, as a fresh stat asks.
        """
        vis = caller.visibility
        dst = kwargs.get("dst") if name in DESTINATION_OPS else None
        typed_dst = dst if isinstance(dst, PathSpec) else None
        others = operands(name, kwargs)
        args = (
            WALK_OPS.get(name, 0),
            spelling(path),
            None if typed_dst is None else spelling(typed_dst),
            [spelling(typed) for _, typed in others],
        )
        config = visibility_config(vis)
        nofollow = bool(kwargs.get("nofollow"))
        nodes = self._namespace.nodes
        events = nodes.walk(*args, nofollow, config, [])
        if events and events[-1][0] == WalkEvent.PROBE:
            events = await self._probed(
                events,
                lambda probed: nodes.walk(*args, nofollow, config, probed),
                caller,
                fresh,
            )
        slots: dict[int, list[PathSpec]] = {WHICH_PATH: [path, path, path]}
        if typed_dst is not None:
            slots[WHICH_DST] = [typed_dst, typed_dst, typed_dst]
        for at, (_, typed) in enumerate(others):
            slots[at] = [typed, typed, typed]
        no_follow = False
        rest: list[WalkEventRow] = []
        for at, event in enumerate(events):
            tag = event[0]
            if tag == WalkEvent.FOLLOW:
                rest = events[at + 1 :]
                break
            if tag == WalkEvent.KEEP_FOLLOWING:
                kwargs.pop("nofollow", None)
            elif tag == WalkEvent.NO_FOLLOW:
                no_follow = True
            else:
                apply_event(event, slots, rule_gate)
        walked = slots[WHICH_PATH][1]
        walked_dst = slots[WHICH_DST][1] if typed_dst is not None else None
        if typed_dst is not None:
            kwargs["dst"] = walked_dst
        for checked in (walked, walked_dst):
            if checked is not None:
                self._refuse_machine_changed(checked.virtual)
        return Call(
            name=name,
            path=walked,
            typed=path,
            dst=walked_dst,
            kwargs=kwargs,
            vis=vis,
            caller=caller,
            rule_gate=rule_gate,
            report=report,
            no_follow=no_follow,
            write=name in POLICY_WRITE_OPS,
            slots=slots,
            operands=others,
            walk_args=args,
            vis_config=config,
            follow_events=rest,
        )

    async def _probed(
        self,
        events: list[WalkEventRow],
        ask: Callable[[list[tuple[str, bool, bool]]], list[WalkEventRow]],
        caller: Caller,
        fresh: bool,
    ) -> list[WalkEventRow]:
        """Ask the walk again from its first round's events until it
        needs no more probes, answering each with the dispatcher's own
        stat, as a chain walk reads one.

        Args:
            events (list[WalkEventRow]): the first round's events.
            ask (Callable[[list[tuple[str, bool, bool]]],
                list[WalkEventRow]]): the walk, handed every probe so far
                with its answer; a probe keeps the answers still asked.
            caller (Caller): who walks.
            fresh (bool): ask the backend past the mount's index.
        """
        stat = functools.partial(
            walk_stat, self._dispatch, caller, fresh=fresh
        )
        probed: list[tuple[str, bool, bool]] = []
        while events and events[-1][0] == WalkEvent.PROBE:
            _, probe, kept = cast(tuple[int, str, int], events[-1])
            del probed[kept:]
            exists, is_dir = await entry_kind(
                stat, PathSpec.from_str_path(probe)
            )
            probed.append((probe, exists, is_dir))
            events = ask(probed)
        return events

    def follow(self, call: Call) -> None:
        """Follow the final name, unless the op acts on the name itself.

        ``nofollow`` is the caller's AT_SYMLINK_NOFOLLOW: an op that acts
        on a link entry itself (chown -h writing the link's own attrs)
        keeps the typed path. Consumed here, never forwarded. A copy
        writes its destination as a write does, through a link at the
        final name; a rename moves the name itself. A copy whose two ends
        then name one file is refused: a backend that replaces its
        destination would delete the source first. A write can pin an
        ``expected_target`` across an await. Compare it to the final
        destination of this same walk, after checking the typed path.

        Args:
            call (Call): the walked op; its ``path`` becomes the target.
        """
        nofollow = bool(call.kwargs.pop("nofollow", False))
        events = call.follow_events
        if events is None:
            events = self._namespace.nodes.follow_later(
                *call.walk_args,
                (
                    call.path.virtual,
                    None if call.dst is None else call.dst.virtual,
                    nofollow,
                    call.no_follow,
                ),
                call.vis_config,
                [],
            )
        for at, event in enumerate(events):
            if event[0] == WalkEvent.OPERANDS:
                call.follow_events = events[at:]
                break
            apply_event(event, call.slots, call.rule_gate)
        slot = call.slots[WHICH_PATH]
        if slot[2] is not slot[1]:
            call.walked = slot[1]
            call.path = slot[2]
            # The walk checked the link's own name; the link reaches a
            # path a machine may have changed.
            self._refuse_machine_changed(call.path.virtual)
        if call.name == "write":
            expected = call.kwargs.pop("expected_target", None)
            if expected is not None and call.path.virtual != expected:
                raise eacces(call.typed.virtual)
        if call.dst is not None:
            call.dst = call.kwargs["dst"] = call.slots[WHICH_DST][2]
            self._refuse_machine_changed(call.dst.virtual)

    async def walk_operands(self, call: Call) -> None:
        """Walk and follow each other path argument as the path is.

        The same hides, spelling checks and rule gate apply, so a second
        path is no way around them; the followed spelling replaces it.

        Args:
            call (Call): the followed op; its path arguments are walked.
        """
        events = call.follow_events or []
        if not events or events[-1][0] not in (
            WalkEvent.FOLLOW_LATER,
            WalkEvent.PROBE,
        ):
            for event in events[1:]:
                apply_event(event, call.slots, call.rule_gate)
        else:
            # Each argument is judged before the next one's dots are
            # probed, as one walk after another judged them: a round goes
            # on from the events the last one applied while it opens with
            # them, and walks every argument again where the table changed
            # under a probe, so no argument's refusal is passed over.
            nodes = self._namespace.nodes
            stat = functools.partial(walk_stat, self._dispatch, call.caller)
            probed: list[tuple[str, bool, bool]] = []
            applied: list[WalkEventRow] = []
            while True:
                events = nodes.follow_later(
                    *call.walk_args, None, call.vis_config, probed
                )
                if events[: len(applied)] != applied:
                    for at, (_, typed) in enumerate(call.operands):
                        call.slots[at] = [typed, typed, typed]
                    probed, applied = [], []
                    continue
                probe: tuple[int, str, int] | None = None
                for event in events[len(applied) :]:
                    if event[0] == WalkEvent.PROBE:
                        probe = cast(tuple[int, str, int], event)
                        break
                    apply_event(event, call.slots, call.rule_gate)
                    applied.append(event)
                if probe is None:
                    break
                _, path, kept = probe
                del probed[kept:]
                exists, is_dir = await entry_kind(
                    stat, PathSpec.from_str_path(path)
                )
                probed.append((path, exists, is_dir))
        for at, (key, _) in enumerate(call.operands):
            call.kwargs[key] = call.slots[at][2]

    def _refuse_machine_changed(self, virtual: str) -> None:
        """Refuse a host call at a path a machine changed under a ``sync:
        never`` mount, or above or below one: only the machine holds it
        now. The machine's own client reading the store is let through.

        Args:
            virtual (str): the walked path.

        Raises:
            DirtyOnMachineError: a machine changed it.
        """
        mount = self._namespace.try_mount_for(virtual)
        if mount is not None and mount.machine_changes is not None:
            mount.machine_changes.check(virtual)

    def spelled(self, path: PathSpec, last: bool = True) -> str:
        """Where a path leads walked as typed, links before ``..``, its
        final link followed only when ``last``; a loop of links leaves
        it as typed.

        Args:
            path (PathSpec): the path as the caller named it.
            last (bool): whether to follow a link at the final name.
        """
        spelled = walk_spelling(path, self._namespace.follow)
        try:
            walked = (
                self._namespace.follow(spelled)
                if last
                else self._namespace.follow_parent(spelled)
            )
        except CycleError:
            walked = spelled
        return posixpath.normpath(walked)

    def followed(self, virtual: str) -> str:
        try:
            return self._namespace.follow(virtual)
        except CycleError:
            return virtual
