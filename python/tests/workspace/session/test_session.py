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

import dataclasses
import json

from mirage.policy.match import Outcome
from mirage.policy.types import CommandRule, Decision, Scope
from mirage.secrets.config import EnvVar
from mirage.shell.array import array_set, make_array
from mirage.shell.console import Channel
from mirage.shell.constants import DEFAULT_PATH, FD_STDERR, FD_STDOUT
from mirage.shell.descriptors import (
    Descriptor,
    FileDescription,
    Inherited,
    Level,
    Shadowed,
)
from mirage.shell.variable import ManagedRef, ShellVar, VarAttr
from mirage.types import MountMode, PathSpec
from mirage.workspace.session import SessionState
from mirage.workspace.session.constants import INHERITED_FIELDS
from mirage.workspace.session.session import (
    vars_from_entries,
    vars_from_env,
    vars_from_fields,
    vars_to_fields,
)
from mirage.workspace.session.state import seed_var, set_attr
from tests.fixtures.command_trees import trees

# State that belongs to the line being executed, not to the shell, so a
# fork starts it fresh: the errexit marker and the trap bookkeeping.
TRANSIENT_FIELDS = (
    "errexit_immune",
    "errexit_exiting",
    "shell_exited",
    "err_trap_running",
    "return_trap_running",
    "_prefix_saves",
    "_trap_status",
    "_pipe_status_pending",
    "_parse_current",
    "_parse_row",
    "_line_row",
    "_parse_name",
    "_parse_head",
    "_line_node",
    "_parse_from",
    "_reread",
    "_line_rows",
    "_line_open",
    "terminal",
    "held_as",
    "holds",
    "kept",
    "levels",
    "lent",
    "_alias_expansion",
    "status_writer",
    "_borrowed",
    "substitutions",
    "held_substitutions",
    "closed",
    "pending_signals",
    "signal_trap_running",
    "signal_arrived",
    "fatal_signal",
    "status_before_signal",
    "skips_exit_trap",
    "_positional_held",
    "_env_held",
)


def test_session_defaults():
    s = SessionState(session_id="test")
    assert s.session_id == "test"
    assert s.cwd == "/"
    # bash exports `$PWD` from startup, so even a session that never
    # ran `cd` has one.
    assert s.env == {
        "PWD": "/",
        "PATH": DEFAULT_PATH,
        "IFS": " \t\n",
        "OPTIND": "1",
        "OPTERR": "1",
    }
    assert s.functions == {}
    assert s.last_exit_code == 0


def test_session_custom_cwd():
    s = SessionState(session_id="s1", cwd="/data")
    assert s.cwd == "/data"


def test_session_env():
    s = SessionState(session_id="s1", vars=vars_from_env({"A": "1", "B": "2"}))
    assert s.env["A"] == "1"
    assert s.env["B"] == "2"


def test_session_env_mutation():
    s = SessionState(session_id="s1")
    seed_var(s, "X", "hello")
    assert s.env["X"] == "hello"
    del s.vars["X"]
    assert "X" not in s.env


def test_session_functions():
    s = SessionState(session_id="s1")
    s.functions["myfunc"] = "myfunc() { :; }"
    assert "myfunc" in s.functions


def test_session_exit_code():
    s = SessionState(session_id="s1")
    s.last_exit_code = 42
    assert s.last_exit_code == 42


def test_session_to_dict():
    s = SessionState(
        session_id="s1", cwd="/data", vars=vars_from_env({"K": "V"})
    )
    d = s.to_dict()
    assert d["session_id"] == "s1"
    assert d["cwd"] == "/data"
    assert d["env"] == {
        "K": "V",
        "PWD": "/data",
        "PATH": DEFAULT_PATH,
        "IFS": " \t\n",
        "OPTIND": "1",
        "OPTERR": "1",
    }
    assert "created_at" in d


def test_session_from_dict():
    d = {
        "session_id": "s2",
        "cwd": "/tmp",
        "env": {"A": "1"},
        "created_at": 123.0,
    }
    s = SessionState.from_dict(d)
    assert s.session_id == "s2"
    assert s.cwd == "/tmp"
    assert s.env["A"] == "1"
    assert s.created_at == 123.0


def test_session_roundtrip():
    original = SessionState(
        session_id="rt", cwd="/x", vars=vars_from_env({"K": "V"})
    )
    restored = SessionState.from_dict(original.to_dict())
    assert restored.session_id == original.session_id
    assert restored.cwd == original.cwd
    assert restored.env == original.env


def test_session_roundtrip_keeps_names_declared_and_never_assigned():
    record = {
        "session_id": "rt",
        "env": {},
        "arrays": {"y": {}, "w": {"0": "1"}},
        "assocs": {"m": {}},
        "var_attrs": {"z": "i"},
        "unassigned": ["m", "x", "y", "z"],
    }
    restored = SessionState.from_dict(SessionState.from_dict(record).to_dict())
    lines = [restored.vars.shell.declaration(n) for n in "mwxyz"]
    assert lines == [
        "declare -A m",
        'declare -a w=([0]="1")',
        "declare -- x",
        "declare -a y",
        "declare -i z",
    ]
    assert restored.to_dict()["unassigned"] == ["m", "x", "y", "z"]


def test_session_independent_envs():
    s1 = SessionState(session_id="a")
    s2 = SessionState(session_id="b")
    seed_var(s1, "X", "1")
    assert "X" not in s2.env


def test_session_mount_modes_default_none():
    s = SessionState(session_id="s")
    assert s.mount_modes is None


def test_session_mount_modes_set():
    grants = {"/s3": MountMode.READ, "/slack": MountMode.WRITE}
    s = SessionState(session_id="s", mount_modes=grants)
    assert s.mount_modes == grants


def test_fork_copies_every_field_including_mount_modes():
    original = SessionState(
        session_id="orig",
        cwd="/disk",
        functions={"f": "f() { :; }"},
        last_exit_code=7,
        shell_options={"errexit": True},
        vars={
            "FOO": ShellVar("bar"),
            "HOME": ShellVar(None, frozenset({VarAttr.READONLY})),
            "ARGV": ShellVar(make_array(["a", "b"])),
        },
        mount_modes={
            "/s3": MountMode.READ,
            "/dev": MountMode.EXEC,
            "/": MountMode.EXEC,
        },
    )
    forked = original.fork()
    assert forked.session_id == "orig"
    assert forked.cwd == "/disk"
    assert forked.env == {
        "FOO": "bar",
        "PWD": "/disk",
        "PATH": DEFAULT_PATH,
        "IFS": " \t\n",
        "OPTIND": "1",
        "OPTERR": "1",
    }
    assert forked.mount_modes == {
        "/s3": MountMode.READ,
        "/dev": MountMode.EXEC,
        "/": MountMode.EXEC,
    }
    assert forked.mount_modes is not original.mount_modes
    assert forked.shell_options == {"errexit": True}
    assert "HOME" in forked.readonly_vars
    assert forked.arrays == {"ARGV": make_array(["a", "b"])}
    assert forked.last_exit_code == 7


def test_to_dict_round_trips_mount_modes():
    s = SessionState(
        session_id="s",
        mount_modes={
            "/s3": MountMode.READ,
            "/scratch": MountMode.WRITE,
        },
    )
    data = s.to_dict()
    assert data["mount_modes"] == {"/s3": "read", "/scratch": "write"}
    restored = SessionState.from_dict(data)
    assert restored.mount_modes == {
        "/s3": MountMode.READ,
        "/scratch": MountMode.WRITE,
    }
    assert isinstance(next(iter(restored.mount_modes.values())), MountMode)


def test_to_dict_omits_grants_when_unrestricted():
    s = SessionState(session_id="s")
    data = s.to_dict()
    assert "mount_modes" not in data
    assert SessionState.from_dict(data).mount_modes is None


def test_fork_overrides_apply_without_mutating_original():
    original = SessionState(
        session_id="orig", cwd="/disk", vars=vars_from_env({"FOO": "bar"})
    )
    forked = original.fork(cwd="/ram", vars=vars_from_env({"BAZ": "qux"}))
    assert forked.cwd == "/ram"
    # `$PWD` follows the caller-supplied cwd rather than staying stale.
    assert forked.env == {
        "BAZ": "qux",
        "PWD": "/ram",
        "PATH": DEFAULT_PATH,
        "IFS": " \t\n",
        "OPTIND": "1",
        "OPTERR": "1",
    }
    assert original.cwd == "/disk"
    assert original.env == {
        "FOO": "bar",
        "PWD": "/disk",
        "PATH": DEFAULT_PATH,
        "IFS": " \t\n",
        "OPTIND": "1",
        "OPTERR": "1",
    }


def test_fork_drops_the_logical_cwd_when_the_caller_overrides_cwd():
    # A caller-supplied cwd has no typed spelling behind it, so carrying
    # the source's logical name over would make the fork's `pwd` describe
    # a directory it is not in -- the bug an `execute(cwd=...)` call hit.
    original = SessionState(
        session_id="orig", cwd="/data/deep/real", logical_cwd="/data/lk"
    )
    assert original.fork(cwd="/ram").logical_cwd is None
    assert original.fork().logical_cwd == "/data/lk"


def test_fork_keeps_an_explicit_logical_cwd_beside_a_cwd_override():
    original = SessionState(session_id="orig", cwd="/a")
    forked = original.fork(cwd="/data/deep/real", logical_cwd="/data/lk")
    assert forked.logical_cwd == "/data/lk"


def test_fork_deep_copies_mutable_containers():
    original = SessionState(
        session_id="orig",
        vars={
            "FOO": ShellVar("bar"),
            "A": ShellVar(make_array(["1"])),
        },
    )
    forked = original.fork()
    seed_var(forked, "NEW", "leaked?")
    array_set(forked.arrays["A"], 1, "2")
    assert "NEW" not in original.env
    assert original.arrays["A"] == make_array(["1"])


def test_every_field_is_classified_as_inherited_or_transient():
    declared = {f.name for f in dataclasses.fields(SessionState)}
    classified = set(INHERITED_FIELDS) | set(TRANSIENT_FIELDS)
    assert declared == classified


def test_fork_carries_every_inherited_field():
    original = SessionState(session_id="orig", script_name="/data/run.sh")
    assert original.fork().script_name == "/data/run.sh"


def test_a_plain_fork_is_the_one_an_override_makes():
    original = SessionState(
        session_id="orig",
        cwd="/disk",
        functions={"f": "f() { :; }"},
        last_exit_code=7,
        vars={"FOO": ShellVar("bar"), "A": ShellVar(make_array(["1"]))},
        mount_modes={"/": MountMode.EXEC},
        positional_args=["x"],
    )
    plain, other = original.fork(), original.fork(session_id="orig")
    assert vars(plain).keys() == vars(other).keys()
    for name in vars(plain):
        held, made = getattr(plain, name), getattr(other, name)
        if type(held).__eq__ is not object.__eq__:
            assert held == made, name
        else:
            assert type(held) is type(made), name


def test_argv0_keeps_an_empty_script_name():
    assert SessionState(session_id="s").argv0 == "mirage"
    assert SessionState(session_id="s", script_name="").argv0 == ""


def test_to_dict_carries_the_attributes_beside_the_values():
    s = SessionState(session_id="s1")
    seed_var(s, "PLAIN", "hello")
    s.vars["EXPO"] = ShellVar("world", frozenset({VarAttr.EXPORT}))
    s.vars["MARKED"] = ShellVar(
        None, frozenset({VarAttr.EXPORT, VarAttr.READONLY})
    )
    data = s.to_dict()
    # `env` stays a plain name/value map, the shape an embedder writes
    # and the other language reads; the letters ride beside it. An unset
    # name has no value to carry and appears only in `var_attrs`.
    assert data["env"] == {
        "PWD": "/",
        "PATH": DEFAULT_PATH,
        "IFS": " \t\n",
        "OPTIND": "1",
        "OPTERR": "1",
        "PLAIN": "hello",
        "EXPO": "world",
    }
    assert data["var_attrs"] == {
        "PWD": "x",
        "OPTIND": "i",
        "EXPO": "x",
        "MARKED": "rx",
    }


def test_var_attrs_is_written_even_when_empty():
    # Its *presence* is the discriminator, so it has to be there even
    # with nothing in it. Written only when non-empty, a session whose
    # last attribute had been cleared serialized as a bare process
    # environment, and the reload re-exported everything it held.
    s = SessionState(session_id="s1")
    seed_var(s, "X", "secret")
    # `export -n PWD` and `unset OPTIND` clear the attributes a fresh
    # session carries.
    set_attr(s, "PWD", VarAttr.EXPORT, False)
    del s.vars["OPTIND"]
    data = s.to_dict()
    assert data["var_attrs"] == {}
    back = SessionState.from_dict(data)
    assert back.vars["X"] == ShellVar("secret", frozenset())
    assert VarAttr.EXPORT not in back.vars["PWD"].attrs


def test_a_stored_session_round_trips_without_promoting_anything():
    # The bug this replaced: `to_dict` wrote every scalar under `env` and
    # `from_dict` read `env` as a process environment, so one flush and
    # reload turned a plain `X=hello` into an exported one and shipped it
    # to every child runtime.
    s = SessionState(session_id="s1")
    seed_var(s, "PLAIN", "hello")
    s.vars["EXPO"] = ShellVar("world", frozenset({VarAttr.EXPORT}))
    s.vars["MARKED"] = ShellVar(None, frozenset({VarAttr.READONLY}))
    back = SessionState.from_dict(s.to_dict())
    assert back.vars["PLAIN"] == ShellVar("hello", frozenset())
    assert back.vars["EXPO"] == ShellVar("world", frozenset({VarAttr.EXPORT}))
    assert back.vars["MARKED"] == ShellVar(None, frozenset({VarAttr.READONLY}))


def test_a_payload_with_no_attributes_is_read_as_a_process_environment():
    # An embedder's dict, or a record another writer hand-built, carries
    # values and no letters. That shape *is* a process environment, so
    # every name in it is exported -- which is what `ws.env = {...}` and
    # a cross-language handoff both mean.
    back = SessionState.from_dict({"session_id": "x", "env": {"A": "1"}})
    assert back.vars["A"] == ShellVar("1", frozenset({VarAttr.EXPORT}))


def test_session_command_trees_round_trip_through_the_record():
    own = trees({"rm": "deny"}, mounts={"/repo": {"git": {"push": "ask"}}})
    s = SessionState(session_id="s1", commands=own)
    d = s.to_dict()
    assert d["command_trees"] == [
        {"mount": "", "commands": {"rm": "deny"}},
        {"mount": "/repo", "commands": {"git": {"push": "ask"}}},
    ]
    assert "commands" not in d
    assert SessionState.from_dict(d).commands == own
    assert "command_trees" not in SessionState(session_id="s2").to_dict()


def test_session_decisions_round_trip_through_the_record():
    rule = CommandRule(reason="sign-off", commands=("git push",))
    records = (
        Decision(
            id="d1",
            session_id="s1",
            command="git",
            argv=("push",),
            cwd="/repo",
            paths=(),
            reason="sign-off",
            rule=rule,
            outcome=Outcome.ALLOW,
            scope=Scope.SESSION,
        ),
        Decision(
            id="d2",
            session_id="s1",
            command="git",
            argv=("push", "--force"),
            cwd="/repo",
            paths=(),
            reason="sign-off",
            rule=rule,
            outcome=Outcome.DENY,
        ),
    )
    s = SessionState(session_id="s1", decisions=records)
    d = s.to_dict()
    assert [r["id"] for r in d["decisions"]] == ["d1", "d2"]
    assert [r["outcome"] for r in d["decisions"]] == ["allow", "deny"]
    assert [r["scope"] for r in d["decisions"]] == ["session", "once"]
    assert SessionState.from_dict(d).decisions == records
    # Nothing held writes nothing, and a fork carries what is held.
    assert "decisions" not in SessionState(session_id="s2").to_dict()
    assert s.fork().decisions == records


def test_vars_from_entries_literal_short_form_exports():
    out = vars_from_entries({"APP": "myapp"})
    assert out == {"APP": ShellVar("myapp", frozenset({VarAttr.EXPORT}))}


def test_vars_from_entries_literal_long_form_attrs():
    out = vars_from_entries(
        {
            "EDITOR": EnvVar(value="vi", readonly=True),
            "LOCAL": EnvVar(value="x", export=False),
        }
    )
    assert out["EDITOR"] == ShellVar(
        "vi", frozenset({VarAttr.EXPORT, VarAttr.READONLY})
    )
    assert out["LOCAL"] == ShellVar("x", frozenset())


def test_vars_from_entries_managed_is_exported_unset():
    out = vars_from_entries(
        {
            "TOKEN": EnvVar.model_validate(
                {"from": "aws-sm", "ref": "prod/tokens", "key": "api"}
            )
        }
    )
    var = out["TOKEN"]
    assert var.value is None
    assert var.attrs == frozenset({VarAttr.EXPORT})
    assert var.managed == ManagedRef("aws-sm", "prod/tokens", "api", False)


def test_vars_from_entries_key_defaults_to_the_name():
    out = vars_from_entries({"DB_URL": EnvVar.model_validate({"from": "env"})})
    assert out["DB_URL"].managed == ManagedRef("env", "", "DB_URL", False)


def test_vars_from_entries_eager_flag():
    out = vars_from_entries(
        {"T": EnvVar.model_validate({"from": "env", "fetch": "eager"})}
    )
    assert out["T"].managed == ManagedRef("env", "", "T", True)


def test_vars_from_entries_coerces_raw_mappings():
    out = vars_from_entries(
        {
            "A": {"value": "1"},
            "B": {"from": "env"},
        }
    )
    assert out["A"] == ShellVar("1", frozenset({VarAttr.EXPORT}))
    assert out["B"].managed == ManagedRef("env", "", "B", False)


def test_vars_from_entries_keeps_readonly_on_managed():
    out = vars_from_entries({"T": {"from": "env", "readonly": True}})
    assert out["T"].attrs == frozenset({VarAttr.EXPORT, VarAttr.READONLY})
    assert out["T"].managed == ManagedRef("env", "", "T", False)
    assert out["T"].value is None


def _managed_session() -> SessionState:
    exported = frozenset({VarAttr.EXPORT})
    return SessionState(
        session_id="s1",
        vars={
            "FETCHED": ShellVar(
                "s3cr3t",
                exported,
                managed=ManagedRef("aws-sm", "prod", "api", False),
            ),
            "PENDING": ShellVar(
                None, exported, managed=ManagedRef("env", "", "PENDING", True)
            ),
            "PLAIN": ShellVar("hello", frozenset()),
        },
    )


def test_managed_vars_serialize_as_pointers_never_values():
    d = _managed_session().to_dict()
    # The fetched plaintext must not land anywhere in the record.
    assert "FETCHED" not in d["env"]
    assert "PENDING" not in d["env"]
    assert "s3cr3t" not in json.dumps(d)
    assert d["managed"] == {
        "FETCHED": {"from": "aws-sm", "ref": "prod", "key": "api"},
        "PENDING": {
            "from": "env",
            "ref": "",
            "key": "PENDING",
            "fetch": "eager",
        },
    }
    # The letters still record, so a stripped payload keeps the name.
    assert d["var_attrs"]["FETCHED"] == "x"
    assert d["env"]["PLAIN"] == "hello"


def test_managed_arrays_serialize_only_the_pointer():
    ref = ManagedRef("env", "", "TOKEN")
    session = SessionState(
        session_id="s",
        vars={
            "INDEXED": ShellVar(make_array(["sensitive"]), managed=ref),
            "KEYED": ShellVar({"key": "sensitive"}, managed=ref),
            "PLAIN": ShellVar(make_array(["public"])),
            "MAP": ShellVar({"key": "public"}),
        },
    )
    data = session.to_dict()
    assert "sensitive" not in json.dumps(data)
    pointer = {"from": "env", "ref": "", "key": "TOKEN"}
    assert data["managed"] == {"INDEXED": pointer, "KEYED": pointer}
    assert data["arrays"] == {"PLAIN": {"0": "public"}}
    assert data["assocs"] == {"MAP": {"key": "public"}}


def test_managed_vars_restore_declared_but_unfetched():
    restored = SessionState.from_dict(_managed_session().to_dict())
    for name, eager in (("FETCHED", False), ("PENDING", True)):
        var = restored.vars[name]
        assert var.value is None, name
        assert var.attrs == frozenset({VarAttr.EXPORT}), name
        assert var.managed is not None and var.managed.eager is eager, name
    assert restored.vars["FETCHED"].managed == ManagedRef(
        "aws-sm", "prod", "api", False
    )
    assert restored.vars["PLAIN"] == ShellVar("hello", frozenset())


def test_a_smuggled_value_for_a_managed_name_is_discarded_on_load():
    d = _managed_session().to_dict()
    tampered = dict(d)
    tampered["env"] = {**d["env"], "FETCHED": "planted"}
    restored = SessionState.from_dict(tampered)
    assert restored.vars["FETCHED"].value is None
    assert restored.vars["FETCHED"].managed is not None


def test_managed_names_override_stored_array_values():
    data = _managed_session().to_dict()
    data["arrays"] = {"FETCHED": {"0": "planted"}}
    data["assocs"] = {"PENDING": {"key": "planted"}}
    restored = SessionState.from_dict(data)
    for name in ("FETCHED", "PENDING"):
        assert restored.vars[name].value is None
        assert restored.vars[name].managed is not None
    assert "planted" not in json.dumps(restored.to_dict())


def test_a_session_with_no_managed_vars_writes_no_managed_key():
    s = SessionState(session_id="s2", vars=vars_from_env({"A": "1"}))
    assert "managed" not in s.to_dict()


def test_vars_fields_round_trip_keeps_the_pointer_never_a_value():
    table = vars_from_entries(
        {
            "TOKEN": {"from": "aws-sm", "ref": "prod", "key": "api"},
            "MODE": "prod",
        }
    )
    fields = vars_to_fields(table)
    assert "TOKEN" not in fields["env"]
    assert fields["managed"]["TOKEN"] == {
        "from": "aws-sm",
        "ref": "prod",
        "key": "api",
    }
    restored = vars_from_fields(fields)
    assert restored["TOKEN"].value is None
    assert restored["TOKEN"].managed == ManagedRef(
        "aws-sm", "prod", "api", False
    )
    assert restored["MODE"] == table["MODE"]


def test_vars_fields_round_trip_keeps_eager():
    table = vars_from_entries(
        {"E": {"from": "aws-sm", "ref": "prod", "fetch": "eager"}}
    )
    restored = vars_from_fields(vars_to_fields(table))
    managed = restored["E"].managed
    assert managed is not None and managed.eager


def test_vars_fields_never_writes_a_fetched_value():
    table = vars_from_entries({"T": {"from": "aws-sm", "ref": "prod"}})
    table["T"] = dataclasses.replace(table["T"], value="plain")
    fields = vars_to_fields(table)
    assert "T" not in fields["env"]
    assert vars_from_fields(fields)["T"].value is None


def test_session_profile_round_trips_and_is_omitted_when_none():
    assert "profile" not in SessionState(session_id="a").to_dict()
    original = SessionState(session_id="rt", profile="admin")
    data = original.to_dict()
    assert data["profile"] == "admin"
    assert SessionState.from_dict(data).profile == "admin"
    assert original.fork().profile == "admin"


def test_what_the_shell_keeps_between_lines_round_trips():
    fresh = SessionState(session_id="a").to_dict()
    for key in (
        "aliases",
        "shell_options",
        "shopts",
        "umask",
        "logical_cwd",
        "exit_trap",
    ):
        assert key not in fresh
    original = SessionState(
        session_id="rt",
        shell_options={"pipefail": True},
        aliases={"ll": "ls -l"},
        shopts={"nullglob": True},
        umask=0o077,
        logical_cwd="/link",
        exit_trap="echo bye",
        err_trap="",
    )
    restored = SessionState.from_dict(original.to_dict())
    assert restored.aliases == {"ll": "ls -l"}
    assert restored.shell_options == {"pipefail": True}
    assert restored.shopts == {"nullglob": True}
    assert restored.umask == 0o077
    assert restored.logical_cwd == "/link"
    assert (restored.exit_trap, restored.err_trap, restored.return_trap) == (
        "echo bye",
        "",
        None,
    )


def test_sessions_loaded_from_one_record_share_no_tables():
    record = SessionState(
        session_id="s",
        aliases={"ll": "ls -l"},
        shell_options={"pipefail": True},
        shopts={"nullglob": True},
    ).to_dict()
    a = SessionState.from_dict(record)
    b = SessionState.from_dict(record)
    a.aliases["x"] = "y"
    a.shell_options["errexit"] = True
    a.shopts["dotglob"] = True
    assert (b.aliases, b.shell_options, b.shopts) == (
        {"ll": "ls -l"},
        {"pipefail": True},
        {"nullglob": True},
    )
    assert record["aliases"] == {"ll": "ls -l"}


def test_function_sources_and_readonly_metadata_round_trip_without_tree_ownership():
    source = "f() { echo a; }"
    parent = SessionState(
        session_id="s",
        functions={"f": source},
        readonly_functions={"f"},
        exported_functions={"f"},
    )
    restored = SessionState.from_dict(parent.to_dict())
    assert restored.functions == {"f": source}
    assert restored.readonly_functions == {"f"}
    assert restored.exported_functions == {"f"}
    child = restored.fork()
    child.functions.clear()
    child.readonly_functions.clear()
    child.exported_functions.clear()
    assert restored.functions == parent.functions
    assert restored.readonly_functions == {"f"}
    assert restored.exported_functions == {"f"}


def test_a_recorded_session_keeps_the_startup_vars_it_unset():
    s = SessionState(session_id="s")
    for name in ("OPTIND", "OPTERR", "IFS"):
        del s.vars[name]
    back = SessionState.from_dict(s.to_dict())
    assert not {"OPTIND", "OPTERR", "IFS"} & set(back.vars)
    bare = SessionState.from_dict({"session_id": "s", "env": {"A": "1"}})
    assert bare.vars["OPTIND"] == ShellVar("1", frozenset({VarAttr.INTEGER}))


def test_new_shell_starts_from_the_environment():
    exported = frozenset({VarAttr.EXPORT})
    token = ManagedRef("env", "", "TOKEN")
    parent = SessionState(
        session_id="s",
        cwd="/w",
        vars={
            "PLAIN": ShellVar("p"),
            "OUT": ShellVar("o", exported | {VarAttr.READONLY}),
            "ARR": ShellVar(make_array(["a"]), exported),
            "UNSET": ShellVar(None, exported),
            "IFS": ShellVar(",", exported),
            "TOKEN": ShellVar(None, exported, token),
            "OPTIND": ShellVar("5", exported),
            "RANDOM": ShellVar("42", exported),
        },
        functions={"f": "f() { :; }", "g": "g() { :; }"},
        exported_functions={"f"},
        readonly_functions={"f"},
        aliases={"a": "echo"},
        shell_options={"errexit": True},
        last_exit_code=1,
        umask=0o077,
    )
    parent._getopts_pos, parent._getopts_optind = 2, 1
    child = parent.new_shell()
    assert child.vars == {
        "OUT": ShellVar("o", exported),
        "TOKEN": ShellVar(None, exported, token),
        "OPTIND": ShellVar("1", exported | {VarAttr.INTEGER}),
        "OPTERR": ShellVar("1"),
        "RANDOM": ShellVar("42", exported),
        "PWD": ShellVar("/w", exported),
        "PATH": ShellVar(DEFAULT_PATH),
        "IFS": ShellVar(" \t\n"),
    }
    assert child.functions == {"f": "f() { :; }"}
    assert child.exported_functions == {"f"}
    assert child.readonly_functions == set()
    assert (child.aliases, child.shell_options) == ({}, {})
    assert (child.last_exit_code, child.cwd, child.umask) == (0, "/w", 0o077)
    assert (child._getopts_pos, child._getopts_optind) == (0, None)
    assert set(parent.functions) == {"f", "g"}
    assert parent.vars["PLAIN"] == ShellVar("p")


def test_a_profile_network_survives_the_record():
    session = SessionState(session_id="s")
    session.network = {"allowed_domains": ["*.github.com"]}
    data = json.loads(json.dumps(session.to_dict()))
    assert SessionState.from_dict(data).network == {
        "allowed_domains": ["*.github.com"]
    }
    assert "network" not in SessionState(session_id="t").to_dict()


def test_a_new_shell_carries_home_as_a_login_exports_it():
    parent = SessionState(session_id="s", vars={"HOME": ShellVar("/root")})
    assert parent.new_shell().vars["HOME"] == ShellVar("/root")
    bare = SessionState(session_id="s")
    assert "HOME" not in bare.new_shell().vars


def _exec_stdout(session: SessionState, path: str) -> Descriptor:
    """Point a session's stdout at a file, as ``exec > path`` does."""
    file = FileDescription(PathSpec.from_str_path(path))
    session.exec_stdout = path
    session.descriptors[FD_STDOUT] = Descriptor(path, file=file)
    return session.descriptors[FD_STDOUT]


def test_moved_is_where_an_exec_put_a_stream_beneath_the_redirects_run():
    session = SessionState(session_id="t")
    assert session.moved(FD_STDOUT) is None
    log = _exec_stdout(session, "/data/log")
    assert session.moved(FD_STDOUT) is log
    assert session.moved(FD_STDERR) is None
    # `cmd >f` takes fd 1 over: what runs under it finds it as given, and an
    # asker around it still finds the log.
    own = Inherited(session.terminal, Channel.STDOUT)
    given = Descriptor("/data/f")
    session.levels.append(
        Level({FD_STDOUT: Shadowed(own, log, given)}, {1: None, 2: None}, {})
    )
    session.exec_stdout = None
    session.descriptors[FD_STDOUT] = given
    assert session.moved(FD_STDOUT) is None
    assert session.moved(FD_STDOUT, 0) is log
    assert session.rebound(FD_STDOUT) is None
    inner = _exec_stdout(session, "/data/g")
    assert session.moved(FD_STDOUT) is inner
    assert session.moved(FD_STDOUT, 0) is log
    assert session.rebound(FD_STDOUT) is inner


def test_rebound_starts_from_the_innermost_redirect():
    session = SessionState(session_id="t")
    log = _exec_stdout(session, "/data/log")
    assert session.rebound(FD_STDOUT) is log
    session.levels.append(Level({}, {FD_STDOUT: log, FD_STDERR: None}, {}))
    assert session.rebound(FD_STDOUT) is None
    terminal = Inherited(session.terminal, Channel.STDOUT)
    session.exec_stdout = None
    session.descriptors[FD_STDOUT] = back = Descriptor("&1", stream=terminal)
    assert session.rebound(FD_STDOUT) is back


def test_a_child_shell_is_given_the_streams_its_parent_moved():
    session = SessionState(session_id="t")
    log = _exec_stdout(session, "/data/log")
    for child in (session.subshell(), session.new_shell()):
        # It passes them up to the parent, which sends them on to the log.
        assert child.descriptors[FD_STDOUT] is log
        assert child.moved(FD_STDOUT) is None
        assert child.rebound(FD_STDOUT) is None
        inner = _exec_stdout(child, "/data/inner")
        assert child.moved(FD_STDOUT) is inner
    assert session.moved(FD_STDOUT) is log
