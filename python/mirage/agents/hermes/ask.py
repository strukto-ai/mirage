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

import asyncio
import dataclasses
import hashlib
import logging
import re
import shlex
import threading
import weakref
from collections.abc import Callable, Iterable, Iterator, Mapping
from contextvars import ContextVar
from typing import Protocol

from gateway.session_context import get_session_env

from mirage.agents.hermes.constants import (
    EXPLAIN_SESSION,
    EXPLAIN_TIMEOUT,
    SESSION_KEY,
    TOOL,
)
from mirage.agents.hermes.credentials import SCOPE
from mirage.policy import Decision, Outcome, Scope
from mirage.policy.types import (
    Ask,
    CommandExplanation,
    CommandRule,
    ShellExplanation,
    ShellNode,
)
from mirage.types import JsonValue
from mirage.workspace.node.inner_lines import Word, inner_lines
from mirage.workspace.session.session import SessionState
from mirage.workspace.workspace import Workspace

logger = logging.getLogger(__name__)

CALL: ContextVar[str] = ContextVar("mirage_hermes_call", default="")

APPROVED: ContextVar[frozenset[CommandRule]] = ContextVar(
    "mirage_hermes_approved", default=frozenset()
)

DEFINITION = re.compile(r"\s*(function\s+\S+|[^\s()]+\s*\(\s*\))")


class Located(Protocol):
    """An environment, as far as its working directory and the script
    Hermes wraps a command in."""

    cwd: str
    _wrap_command: Callable[..., str]


@dataclasses.dataclass(frozen=True, slots=True)
class Served:
    """The workspace a Hermes profile runs in, as the provider built it.

    Args:
        workspace (Workspace): The workspace.
        origin (str): The workspace YAML's path, naming it in grants.
        secrets (Mapping[str, str]): The keys Hermes gave the YAML.
    """

    workspace: Workspace
    origin: str
    secrets: Mapping[str, str]


@dataclasses.dataclass(frozen=True, slots=True)
class Grant:
    """A card Hermes is showing, or has passed, for one terminal call.

    Args:
        session_key (str): The Hermes session the call belongs to.
        rules (frozenset[CommandRule]): The Mirage rules it asks about.
        words (frozenset[str]): Every command word the line runs, Hermes'
            wrapper included.
    """

    session_key: str
    rules: frozenset[CommandRule]
    words: frozenset[str]


def commands(
    node: ShellNode | CommandExplanation,
) -> Iterator[CommandExplanation]:
    """Every command of an explained line, nested lines included.

    Args:
        node (ShellNode | CommandExplanation): Where to start.
    """
    if isinstance(node, CommandExplanation):
        yield node
    for child in node.children:
        yield from commands(child)


def hidden(
    node: ShellNode | CommandExplanation,
    defined: frozenset[str],
    defining: bool = False,
) -> bool:
    """Whether a line runs something its explanation cannot show: a
    script, a sourced file, an ``eval`` of a variable, a command word
    built as it runs, or a function or alias an earlier line defined.

    Args:
        node (ShellNode | CommandExplanation): Where to start.
        defined (frozenset[str]): The functions and aliases the
            workspace's sessions hold, whose bodies the explanation cannot
            see.
        defining (bool): Whether ``node`` sits in a function definition,
            whose body is explained where the function runs.
    """
    if isinstance(node, CommandExplanation):
        if node.command in defined:
            return True
        words = [Word(word.text, word.text) for word in node.words[1:]]
        if not node.children and inner_lines(node.command, words):
            return True
    elif node.type == "group" and DEFINITION.match(node.text):
        defining = True
    elif node.type == "command" and not defining:
        return True
    return any(hidden(child, defined, defining) for child in node.children)


def armed(state: SessionState) -> bool:
    """Whether a session holds a trap action, which runs inside whatever
    later line sets it off, where that line's explanation cannot show it.

    Args:
        state (SessionState): The session.
    """
    return any(
        (
            state.exit_trap,
            state.err_trap,
            state.return_trap,
            *state.signal_traps.values(),
        )
    )


def unseen(sessions: Iterable[SessionState]) -> frozenset[str] | None:
    """The functions and aliases the sessions hold, whose bodies no
    explanation shows, or None while one holds a trap.

    Args:
        sessions (Iterable[SessionState]): The workspace's sessions.
    """
    states = list(sessions)
    if any(armed(state) for state in states):
        return None
    return frozenset(
        name for state in states for name in (*state.functions, *state.aliases)
    )


def standing(
    grant: Grant | None, sessions: Iterable[SessionState]
) -> frozenset[CommandRule]:
    """The rules a grant still approves as its line starts: none once a
    session holds a trap, or a function or alias named after a word the
    line runs, that came after the card.

    Args:
        grant (Grant | None): The call's grant.
        sessions (Iterable[SessionState]): The workspace's sessions.
    """
    defined = unseen(sessions)
    if grant is None or defined is None or grant.words & defined:
        return frozenset()
    return grant.rules


def asked_rules(
    explained: ShellExplanation, defined: frozenset[str] = frozenset()
) -> frozenset[CommandRule]:
    """The rules a line would ask about that nothing covers yet.

    Empty when a card would not help or could not tell the whole story:
    a command would be refused anyway, an ask names no document rule a
    grant could match, or the line runs something explain cannot show,
    whose asks a grant for the visible ones would let through.

    Args:
        explained (ShellExplanation): The line, explained.
        defined (frozenset[str]): The functions and aliases the
            workspace's sessions hold.
    """
    if explained.outcome is Outcome.DENY or hidden(explained.node, defined):
        return frozenset()
    rules: set[CommandRule] = set()
    for node in commands(explained.node):
        if node.outcome is Outcome.DENY:
            return frozenset()
        if node.outcome is not Outcome.ASK or node.decision is None:
            continue
        for answer in node.answers:
            if not isinstance(answer, Ask):
                continue
            if answer.rule is None:
                return frozenset()
            rules.update(answer.rules or (answer.rule,))
    return frozenset(rules)


def rule_key(origin: str, profile: str, rules: frozenset[CommandRule]) -> str:
    """The key Hermes files a "session" or "always" answer under.

    Args:
        origin (str): The workspace YAML's path.
        profile (str): The profile the rules belong to.
        rules (frozenset[CommandRule]): The rules the card is about.
    """
    ordered = sorted(rules, key=repr)
    places = "+".join(f"{rule.mount}{rule.at}" for rule in ordered)
    digest = hashlib.sha256(repr(ordered).encode()).hexdigest()[:8]
    return f"mirage:{origin}:{profile}:{places}:{digest}"


def backgrounds(command: str) -> bool:
    """Whether Hermes would run the command as a background job.

    Args:
        command (str): The command as the agent wrote it.
    """
    tail = command.rstrip()
    return tail.endswith("&") and not tail.endswith("&&")


class HermesAsk:
    """Mirage's ask rules on Hermes' own approval card.

    Before Hermes runs a terminal call, its ``pre_tool_call`` hook asks
    Mirage, without running anything, which ask rules the command would
    meet. If any, the hook sends the call to Hermes' approval gate, which
    shows the card, remembers "session" and "always" answers and follows
    Hermes' approval settings. Hermes runs the call only once it is
    approved, inside its ``tool_execution`` middleware, which names the
    call to the environment; the run then lets those rules through for
    that call's line. An ask the command did not show beforehand stays
    pending.

    Args:
        served (Callable[[], Served | None]): The workspace the current
            Hermes profile runs in, None when its terminal runs elsewhere.
    """

    def __init__(self, served: Callable[[], Served | None]) -> None:
        self._served = served
        self._lock = threading.Lock()
        self._pending: dict[str, Grant] = {}
        self._running: set[str] = set()
        self._places: dict[str, weakref.ref[Located]] = {}
        self._profiles: weakref.WeakKeyDictionary[Workspace, str] = (
            weakref.WeakKeyDictionary()
        )

    def pre_tool_call(
        self,
        tool_name: str = "",
        args: Mapping[str, JsonValue] | None = None,
        tool_call_id: str = "",
        **kwargs: JsonValue,
    ) -> dict[str, str] | None:
        """Hermes' ``pre_tool_call`` hook. It never raises: a failure
        leaves the call to Mirage, which refuses the ask.

        Args:
            tool_name (str): The tool Hermes is about to run.
            args (Mapping[str, JsonValue] | None): Its arguments.
            tool_call_id (str): The call's id; a call without one
                gets no card.
            **kwargs (JsonValue): Hermes' other call ids, unused.
        """
        if (
            tool_name != TOOL
            or not tool_call_id
            or not isinstance(args, Mapping)
        ):
            return None
        command = args.get("command")
        if not isinstance(command, str) or args.get("background"):
            return None
        if backgrounds(command):
            return None
        workdir = args.get("workdir")
        try:
            return self._escalate(
                command,
                workdir if isinstance(workdir, str) else "",
                tool_call_id,
            )
        except Exception as exc:
            logger.debug("mirage could not explain %r: %r", command, exc)
            return None

    def _escalate(
        self, command: str, workdir: str, tool_call_id: str
    ) -> dict[str, str] | None:
        served = self._served()
        loop = served.workspace._sync_bridge.loop if served else None
        if served is None or loop is None:
            return None
        session_key = get_session_env(SESSION_KEY)
        place = self._place(session_key)
        cwd = workdir or (place.cwd if place is not None else "")
        line = f"cd {shlex.quote(cwd)} && {command}" if cwd else command
        wrapper = place or self._anywhere()
        wrapped = (
            wrapper._wrap_command(
                command, cwd or wrapper.cwd, cwd_fallback=not workdir
            )
            if wrapper is not None
            else line
        )
        future = asyncio.run_coroutine_threadsafe(
            self._explain(served, line, wrapped), loop
        )
        try:
            rules, profile, words = future.result(EXPLAIN_TIMEOUT)
        except TimeoutError:
            future.cancel()
            raise
        if not rules:
            return None
        with self._lock:
            self._pending[tool_call_id] = Grant(session_key, rules, words)
        reasons = "; ".join(
            sorted({rule.reason for rule in rules if rule.reason})
        )
        message = f"Mirage asks before running: {command}"
        return {
            "action": "approve",
            "message": f"{message} ({reasons})" if reasons else message,
            "rule_key": rule_key(served.origin, profile, rules),
        }

    async def _explain(
        self, served: Served, line: str, wrapped: str
    ) -> tuple[frozenset[CommandRule], str, frozenset[str]]:
        workspace = served.workspace
        if workspace not in self._profiles:
            SCOPE.set(served.secrets)
            state = workspace.create_session(EXPLAIN_SESSION)
            self._profiles[workspace] = state.profile or ""
        profile = self._profiles[workspace]
        defined = unseen(workspace.list_sessions())
        if defined is None:
            logger.debug("mirage shows no card while a trap is set: %r", line)
            return frozenset(), profile, frozenset()
        explained = await workspace.explain(line, session_id=EXPLAIN_SESSION)
        ran = (
            explained
            if wrapped == line
            else await workspace.explain(wrapped, session_id=EXPLAIN_SESSION)
        )
        if hidden(ran.node, defined):
            logger.debug("mirage cannot read hermes' wrapper: %r", line)
            return frozenset(), profile, frozenset()
        words = frozenset(node.command for node in commands(ran.node))
        return asked_rules(explained, defined), profile, words

    def _place(self, session_key: str) -> Located | None:
        with self._lock:
            ref = self._places.get(session_key)
        return ref() if ref is not None else None

    def tool_execution(
        self,
        next_call: Callable[[], JsonValue],
        tool_call_id: str = "",
        **kwargs: JsonValue,
    ) -> JsonValue:
        """Hermes' ``tool_execution`` middleware: the call it wraps is
        the one running, so only its own grant applies to the lines it
        runs.

        Args:
            next_call (Callable[[], JsonValue]): Runs the call.
            tool_call_id (str): The call's id.
            **kwargs (JsonValue): The rest of Hermes' call, unused.
        """
        token = CALL.set(tool_call_id)
        with self._lock:
            self._running.add(tool_call_id)
        try:
            return next_call()
        finally:
            with self._lock:
                self._running.discard(tool_call_id)
            CALL.reset(token)

    def post_tool_call(
        self, tool_call_id: str = "", **kwargs: JsonValue
    ) -> None:
        """Hermes' ``post_tool_call`` hook: the call is over, run,
        refused or cancelled, so its card no longer stands.

        Args:
            tool_call_id (str): The call's id.
            **kwargs (JsonValue): The rest of Hermes' report, unused.
        """
        with self._lock:
            self._pending.pop(tool_call_id, None)

    def take(self, place: Located) -> Grant | None:
        """The grant for the call whose line is about to run.

        Called on Hermes' thread for the call, where its call id and
        session key are bound. Only that call's own grant matches, and
        only if it was made for the same Hermes session.

        Args:
            place (Located): The environment, whose cwd later
                explanations start from.
        """
        call = CALL.get()
        session_key = get_session_env(SESSION_KEY)
        with self._lock:
            self._places[session_key] = weakref.ref(
                place, lambda _: self._forget(session_key)
            )
            grant = self._pending.get(call) if call else None
        if grant is None or grant.session_key != session_key:
            return None
        return grant

    def detached(self) -> bool:
        """Whether the line about to run belongs to a call that has
        already returned: a background job's poll, whose thread Hermes
        started inside the call that launched the job."""
        call = CALL.get()
        with self._lock:
            return bool(call) and call not in self._running

    def _anywhere(self) -> Located | None:
        with self._lock:
            return next(
                (
                    p
                    for ref in self._places.values()
                    if (p := ref()) is not None
                ),
                None,
            )

    def _forget(self, session_key: str) -> None:
        with self._lock:
            ref = self._places.get(session_key)
            if ref is not None and ref() is None:
                del self._places[session_key]

    async def __call__(self, record: Decision) -> Decision | None:
        """Mirage's ``on_ask``: allow, once, an ask whose rule Hermes
        approved for the line that raised it; leave any other pending.
        The approval rides on that line's own context, so a job an
        earlier line left running in the same session never sees it.

        Args:
            record (Decision): The ask.
        """
        if record.rule not in APPROVED.get():
            return None
        return dataclasses.replace(
            record, outcome=Outcome.ALLOW, scope=Scope.ONCE
        )
