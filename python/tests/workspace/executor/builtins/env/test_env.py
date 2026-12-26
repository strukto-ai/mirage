from unittest.mock import AsyncMock

import pytest

from mirage.io import IOResult
from mirage.io.types import materialize
from mirage.shell.console import JobConsole
from mirage.shell.constants import DEFAULT_PATH
from mirage.shell.variable import ManagedRef, ShellVar, VarAttr
from mirage.workspace.executor.builtins.env import handle_env
from mirage.workspace.executor.builtins.env.env import env_vars
from mirage.workspace.session.session import SessionState
from mirage.workspace.session.state import seed_var, set_attr


def make_session() -> SessionState:
    return SessionState(session_id="s1")


def seed_exported(session: SessionState, name: str, value: str) -> None:
    """Seed a variable the process-view printers will actually list.

    `env`, `printenv` and `export -p` show exported names only, so a
    test whose subject is ordering or quoting has to mark what it seeds
    or it renders nothing at all. `seed_var` alone makes a correct
    plain shell variable, which those three rightly never print.

    Args:
        session (SessionState): the session being seeded.
        name (str): variable name.
        value (str): the value to store.
    """
    seed_var(session, name, value)
    set_attr(session, name, VarAttr.EXPORT)


def _unused_execute_fn():
    raise AssertionError("execute_fn should not be called")


@pytest.mark.asyncio
async def test_env_prints_environment_sorted_by_name():
    session = make_session()
    seed_exported(session, "ZZZ", "1")
    seed_exported(session, "AAA", "2")
    out, io, _ = await handle_env(_unused_execute_fn, [], session)
    assert io.exit_code == 0
    assert await materialize(out) == b"AAA=2\nPWD=/\nZZZ=1\n_=/usr/bin/env\n"


@pytest.mark.asyncio
async def test_env_ignore_environment_and_null_terminator():
    session = make_session()
    seed_var(session, "KEEP", "x")
    out, _, _ = await handle_env(
        _unused_execute_fn, ["-i", "-0", "A=1", "B=2"], session
    )
    assert await materialize(out) == b"A=1\x00B=2\x00"


@pytest.mark.asyncio
async def test_env_unset_removes_variable():
    session = make_session()
    seed_exported(session, "DROP", "1")
    seed_exported(session, "KEEP", "2")
    out, _, _ = await handle_env(_unused_execute_fn, ["-u", "DROP"], session)
    rendered = await materialize(out)
    assert b"DROP=" not in rendered
    assert b"KEEP=2" in rendered


@pytest.mark.asyncio
async def test_env_run_form_forwards_stdin_and_restores_env():
    session = make_session()
    seed_var(session, "FOO", "original")
    execute_fn = AsyncMock(return_value=IOResult(exit_code=0))
    await handle_env(
        execute_fn,
        ["-i", "FOO=temp", "printenv", "FOO"],
        session,
        stdin=b"piped\n",
    )
    execute_fn.assert_awaited_once()
    args, kwargs = execute_fn.call_args
    assert args[0] == "printenv FOO"
    assert kwargs["stdin"] == b"piped\n"
    # The session environment is restored after the inner command runs.
    assert session.env == {
        "PWD": "/",
        "PATH": DEFAULT_PATH,
        "IFS": " \t\n",
        "OPTIND": "1",
        "OPTERR": "1",
        "FOO": "original",
    }


@pytest.mark.asyncio
async def test_env_run_form_writes_where_the_statement_writes():
    # env execs its command onto its own descriptors, so the command
    # writes into the statement's sink as it runs: `env yes | head -n1`
    # ends once head has its line, and stderr keeps its place (`2>&1`).
    execute_fn = AsyncMock(return_value=IOResult(exit_code=0))
    sink = JobConsole()
    await handle_env(execute_fn, ["yes"], make_session(), sink=sink)
    _, kwargs = execute_fn.call_args
    assert kwargs["sink"] is sink


@pytest.mark.asyncio
async def test_env_run_form_drops_a_pending_managed_entry():
    # A still-unfetched managed entry is a scalar in waiting, so the
    # swapped scope drops it like any replaced scalar: surviving would
    # let the inner line fetch a name `-i` just cleared.
    session = make_session()
    session.vars["TOKEN"] = ShellVar(
        None,
        frozenset({VarAttr.EXPORT}),
        managed=ManagedRef("fake", "r", "TOKEN"),
    )
    inner: dict[str, ShellVar] = {}

    async def execute_fn(command, session_id, stdin=None, sink=None):
        inner.update(session.vars)
        return IOResult(exit_code=0)

    await handle_env(execute_fn, ["-i", "printenv", "TOKEN"], session)
    assert "TOKEN" not in inner
    assert session.vars["TOKEN"].managed is not None


def test_a_name_that_is_not_utf8_stays_out_of_a_sessions_variables():
    session = SessionState(session_id="s")
    assert list(env_vars(session, {"A": "1", "B\udcff": "2"})) == ["A"]
