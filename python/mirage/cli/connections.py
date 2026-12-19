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


import json
import math
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, TypedDict
from urllib.parse import quote

import typer
import yaml

from mirage.cli.client import DaemonClient, make_client
from mirage.cli.output import (
    ID_HELP,
    OUTPUT,
    Output,
    emit,
    error_of,
    fail,
    format_table,
    handle_response,
    show,
)
from mirage.utils.yaml import parse_yaml


@dataclass(frozen=True)
class Kind:
    """One kind of saved resource: its command, route and noun."""

    name: str
    route: str
    noun: str


KINDS: tuple[Kind, ...] = (
    Kind("connection", "/v1/connections", "connection"),
    Kind("vfs", "/v1/vfs", "VFS"),
    Kind("tool", "/v1/tools", "tool"),
    Kind("machine", "/v1/machines", "machine"),
)


NO_ARGV_SECRET = (
    "a secret never comes from the command line: use --secret {key} to "
    "read stdin, or --secret {key}=@FILE"
)
SecretSource = str | dict[str, str] | None


@dataclass
class Draft:
    """An entry as the flags and file build it, before it is sent."""

    name: str | None = None
    type: str | None = None
    fields: dict[str, Any] = field(default_factory=dict)
    secrets: list[tuple[str, SecretSource]] = field(default_factory=list)
    plain: set[str] = field(default_factory=set)


def set_value(word: str) -> tuple[str, Any]:
    """A ``--set key=value``: JSON when the value starts with ``{`` or
    ``[``, else the string.

    Args:
        word (str): the flag's value.
    """
    key, eq, raw = word.partition("=")
    if not eq or not key:
        fail(f"--set {word}: a field is key=value", exit_code=2)
    if raw.startswith(("{", "[")):
        try:
            return key, json.loads(raw)
        except json.JSONDecodeError:
            fail(f"--set {key} is not valid JSON", exit_code=2)
    return key, raw


def secret_source(word: str) -> tuple[str, SecretSource]:
    """Parse a field and a reference, file path or stdin request.

    Args:
        word (str): the flag's value.
    """
    key, eq, raw = word.partition("=")
    if not key:
        fail("--secret: name a field", exit_code=2)
    if not eq:
        return key, None
    if raw.startswith("@") and len(raw) > 1:
        return key, raw[1:]
    scheme, _, address = raw.partition("://")
    if scheme == "env" and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", address):
        return key, {"from": "env", "key": address}
    if scheme == "op":
        parts = address.split("/")
        if len(parts) >= 3 and all(p.strip() for p in parts):
            return key, {"from": "1password", "ref": raw, "key": parts[-1]}
    if scheme == "aws-sm":
        ref, _, field = address.partition("#")
        if ref.strip() and field.strip() and "#" not in field:
            return key, {"from": "aws-sm", "ref": ref, "key": field}
    fail(NO_ARGV_SECRET.format(key=key), exit_code=2)


def one_line(text: str) -> str:
    """A secret as read: without the one line ending a file or a pipe
    puts after it.

    Args:
        text (str): the text read.
    """
    if text.endswith("\r\n"):
        return text[:-2]
    return text.removesuffix("\n")


def read_file(path: str) -> str:
    if path == "-" and sys.stdin.isatty():
        fail("pipe input to read from -", exit_code=2)
    try:
        if path == "-":
            return sys.stdin.read()
        return Path(path).read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as err:
        fail(f"cannot read {path}: {err}", exit_code=2)


def label(key: str, name: str) -> str:
    return f"{key[:1].upper()}{key[1:]} for {name}"


def read_secret(
    key: str, source: SecretSource, name: str, interactive: bool
) -> str | dict[str, str]:
    """Pass a reference through to the daemon or read one sealed value.

    Args:
        key (str): the field.
        source (SecretSource): a reference, file, or None for stdin.
        name (str): the entry, for the prompt.
        interactive (bool): whether the user allows prompts.
    """
    if isinstance(source, dict):
        return source
    if source is not None:
        return one_line(read_file(source))
    if sys.stdin.isatty():
        if not interactive:
            fail(
                f"--secret {key} needs a reference, @FILE, piped stdin "
                "or --interactive",
                exit_code=2,
            )
        return str(typer.prompt(label(key, name), hide_input=True))
    line = sys.stdin.readline()
    if line == "":
        fail(f"no value on stdin for --secret {key}", exit_code=2)
    return one_line(line)


def load_draft(path: str, read_sealed: bool = True) -> Draft:
    """An entry from a YAML or JSON file: ``name``, ``type``, ``fields``
    (or ``config``, as ``get -o yaml`` writes it) and ``secrets`` (or
    ``sealed``, as ``get -o yaml`` writes it), the sealed fields to read.

    Args:
        path (str): the file, or ``-`` for stdin.
        read_sealed (bool): whether ``sealed`` names fields to read; an
            update keeps the sealed fields it is not given instead.
    """
    try:
        data = parse_yaml(read_file(path))
    except yaml.YAMLError:
        fail(f"{path} is not YAML or JSON", exit_code=2)
    if not isinstance(data, dict):
        fail(f"{path} must hold a mapping", exit_code=2)
    fields = data.get("fields", data.get("config", {}))
    secrets = data.get(
        "secrets", data.get("sealed", []) if read_sealed else []
    )
    if not isinstance(fields, dict):
        fail(f"{path}: fields must be a mapping", exit_code=2)
    if not isinstance(secrets, list) or not all(
        isinstance(s, str) for s in secrets
    ):
        fail(f"{path}: secrets must be a list of field names", exit_code=2)
    for key in ("name", "type"):
        if key in data and not isinstance(data[key], str):
            fail(f"{path}: {key} must be a string", exit_code=2)
    return Draft(
        name=data.get("name"),
        type=data.get("type"),
        fields=dict(fields),
        secrets=[(s, None) for s in secrets],
    )


def apply_flags(
    draft: Draft, sets: list[str], secrets: list[str], unsets: list[str]
) -> Draft:
    """The flags applied over a draft, in the order a reader expects:
    ``--set`` then ``--unset``, with ``--secret`` read when sent. A
    ``--secret`` replaces the read a file names for the same field.

    Args:
        draft (Draft): the entry so far.
        sets (list[str]): the ``--set`` values.
        secrets (list[str]): the ``--secret`` values.
        unsets (list[str]): the ``--unset`` keys.
    """
    for word in sets:
        key, value = set_value(word)
        draft.fields[key] = value
        draft.plain.add(key)
    for key in unsets:
        draft.fields.pop(key, None)
        draft.plain.discard(key)
    given = [secret_source(word) for word in secrets]
    named = {key for key, _ in given}
    draft.secrets = [s for s in draft.secrets if s[0] not in named] + given
    return draft


def is_pointer(value: Any) -> bool:
    return isinstance(value, dict) and set(value) <= {"from", "ref", "key"}


def prepare_fields(
    kind: Kind, draft: Draft, spec: list[dict[str, Any]]
) -> None:
    """Check secret flags before reading any value and type connection fields.

    Args:
        kind (Kind): the entry kind.
        draft (Draft): the entry.
        spec (list[dict[str, Any]]): the type's fields.
    """
    secret = {f["name"] for f in spec if f.get("secret")}
    for key in sorted(draft.plain & secret):
        if kind.name == "connection" or not is_pointer(draft.fields.get(key)):
            fail(NO_ARGV_SECRET.format(key=key), exit_code=2)
    for key, source in draft.secrets:
        if kind.name == "connection" and key not in secret:
            fail("--secret requires a sealed field", exit_code=2)
        if isinstance(source, dict) and kind.name != "connection":
            fail("--secret references require a connection", exit_code=2)
    if kind.name == "connection":
        for field_spec in spec:
            key = field_spec["name"]
            value = draft.fields.get(key)
            if key in draft.plain and isinstance(value, str):
                draft.fields[key] = typed_answer(field_spec, value)


def missing_required(spec: list[dict[str, Any]], given: set[str]) -> list[str]:
    """The required fields not given, a block's only when the block is
    used, as the server checks them.

    Args:
        spec (list[dict[str, Any]]): the type's fields.
        given (set[str]): the fields given a value.
    """
    out = []
    for f in spec:
        group = f.get("group")
        used = group is None or any(
            g.get("group") == group and g["name"] in given for g in spec
        )
        if f.get("required") and used and f["name"] not in given:
            out.append(f["name"])
    return out


def type_fields(
    client: DaemonClient, kind: Kind, type: str
) -> list[dict[str, Any]]:
    types = handle_response(client.request("GET", f"{kind.route}/types"))
    if not isinstance(types, dict) or type not in types:
        known = ", ".join(types) if isinstance(types, dict) else ""
        fail(f"type must be a {kind.name}: {known}", exit_code=2)
    spec: list[dict[str, Any]] = types[type]
    return spec


# The fields an entry takes exactly one of, by `kind/type`: a field, or a
# block by its group. No one of them is required, so the field spec alone
# would prompt for none. gh authenticates with a token or as an App; an
# mcp tool names its server by URL or by command.
ONE_OF: dict[str, tuple[str, ...]] = {
    "tool/gh": ("token", "app"),
    "tool/mcp": ("url", "command"),
    "connection/github": ("token", "app"),
}
# The credentials an entry takes at most one of: asked at a terminal, where
# an empty answer is none, and never required. A github mount with neither
# reads a public repository.
AT_MOST_ONE_CREDENTIAL: dict[str, tuple[str, ...]] = {
    "vfs/github": ("token", "app"),
}
# A PEM key spans lines, which a prompt cannot take, so its prompt also
# reads `@PATH`.
FILE_PROMPTS = frozenset({"app.private_key"})


def credential_given(credential: str, given: set[str]) -> bool:
    """Whether a credential, a field or a block's group, is given.

    Args:
        credential (str): the field, or the block's group.
        given (set[str]): the fields given a value.
    """
    return credential in given or any(
        key.startswith(f"{credential}.") for key in given
    )


def typed_answer(field: dict[str, Any] | None, answer: str) -> Any:
    """Convert text for a numeric field, leaving IDs typed as strings intact.

    Args:
        field (dict[str, Any] | None): the field's spec.
        answer (str): what was typed.
    """
    if field is None or field.get("type") != "number":
        return answer
    try:
        number = float(answer)
    except ValueError:
        return answer
    if not math.isfinite(number):
        return answer
    return int(number) if number.is_integer() else number


def fill(
    draft: Draft,
    name: str,
    spec: list[dict[str, Any]],
    interactive: bool,
    credentials: tuple[str, ...] = (),
    optional: bool = False,
) -> None:
    """Read the sealed values, then the required fields still missing:
    prompted for in interactive mode, else refused, all named at once. An entry
    that takes one of several credentials and names none is asked which
    one first; an optional one is asked only in a terminal, where an empty
    answer is none.

    Args:
        draft (Draft): the entry.
        name (str): its name, for the prompts.
        spec (list[dict[str, Any]]): the type's fields.
        interactive (bool): whether the user allows prompts.
        credentials (tuple[str, ...]): the credentials it takes one of,
            if any.
        optional (bool): whether it may take none of them.
    """
    for key, source in draft.secrets:
        draft.fields[key] = read_secret(key, source, name, interactive)
    given = {k for k, v in draft.fields.items() if v not in (None, "")}
    unchosen = bool(credentials) and not any(
        credential_given(c, given) for c in credentials
    )
    missing = missing_required(spec, given)
    prompt = interactive and sys.stdin.isatty()
    ask = unchosen and (not optional or prompt)
    if not ask and not missing:
        return
    if not prompt:
        named = [" or ".join(credentials), *missing] if ask else missing
        fail(f"missing required fields: {', '.join(named)}", exit_code=2)
    if ask:
        choices = (*credentials, "") if optional else credentials
        none = " (empty for none)" if optional else ""
        choice: str | None = None
        while choice not in choices:
            choice = str(
                typer.prompt(
                    f"Choose {' or '.join(credentials)} for {name}{none}",
                    default="" if optional else None,
                    show_default=False,
                )
            ).strip()
        block = [
            f["name"]
            for f in spec
            if f.get("group") == choice and f.get("required")
        ]
        if choice:
            missing = [*(block or [choice]), *missing]
    for key in missing:
        field = next((f for f in spec if f["name"] == key), None)
        hint = " (@PATH reads it from a file)" if key in FILE_PROMPTS else ""
        answer = str(
            typer.prompt(
                f"{label(key, name)}{hint}",
                hide_input=bool(field and field.get("secret")),
            )
        )
        if key in FILE_PROMPTS and answer.startswith("@") and len(answer) > 1:
            draft.fields[key] = one_line(read_file(answer[1:]))
        else:
            draft.fields[key] = typed_answer(field, answer)


def text(value: Any) -> str:
    return value if isinstance(value, str) else json.dumps(value)


def format_entry(entry: dict[str, Any]) -> str:
    lines = [f"name: {entry['name']}", f"type: {entry['type']}"]
    lines += [f"{k}: {text(v)}" for k, v in entry.get("config", {}).items()]
    if "workspaces" in entry:
        lines.append(
            "workspaces: " + (", ".join(entry["workspaces"]) or "(none)")
        )
    sources = entry.get("credential_sources", {})
    lines += [
        f"{k}: ({sources.get(k, 'sealed')})" for k in entry.get("sealed", [])
    ]
    return "\n".join(lines)


class Listing(TypedDict):
    items: list[dict[str, str | int]]


def format_entries(listing: Listing, kind: str) -> str:
    headers = ["NAME", "TYPE"]
    if kind == "connection":
        headers.append("USED BY")
    rows = []
    for entry in listing["items"]:
        row = [str(entry["name"]), str(entry["type"])]
        if kind == "connection":
            row.append(str(entry["used_by"]))
        rows.append(row)
    return format_table(headers, rows)


def format_fields(spec: list[dict[str, Any]]) -> str:
    rows = [
        [
            f["name"],
            f["type"],
            (f"if {f['group']}" if f.get("group") else "yes")
            if f.get("required")
            else "",
            "yes" if f.get("secret") else "",
            text(f["default"]) if "default" in f else "",
        ]
        for f in spec
    ]
    return format_table(
        ["FIELD", "TYPE", "REQUIRED", "SECRET", "DEFAULT"], rows
    )


def format_types(types: dict[str, Any], kind: str) -> str:
    rows = [
        [
            name,
            " or ".join(ONE_OF.get(f"{kind}/{name}", ()))
            or ", ".join(f["name"] for f in spec if f.get("required")),
            ", ".join(f["name"] for f in spec if f.get("secret")),
        ]
        for name, spec in types.items()
    ]
    return format_table(["TYPE", "REQUIRED", "SECRET"], rows)


SETS = typer.Option(
    [], "--set", help="key=value; a value starting with { or [ is JSON."
)
SECRETS = typer.Option(
    [],
    "--secret",
    help="A sealed field: prompted for, read from stdin, or KEY=@FILE.",
)
UNSETS = typer.Option([], "--unset", help="Remove a field.")
FILE = typer.Option(
    None, "--file", "-f", help="The entry as YAML or JSON; - for stdin."
)


def kind_app(kind: Kind) -> typer.Typer:
    """The commands of one kind of saved resource, one per route.

    Args:
        kind (Kind): the kind.
    """
    app = typer.Typer(
        help=(
            "Manage credentials shared by workspace mounts and tools."
            if kind.name == "connection"
            else f"Manage saved {kind.noun} configurations."
        ),
        no_args_is_help=True,
    )

    def entry_path(name: str) -> str:
        return f"{kind.route}/{quote(name, safe='')}"

    @app.command("types")
    def types_cmd(
        type: str | None = typer.Argument(None, help="One type's fields."),
    ) -> None:
        """List supported types or inspect one type's fields."""
        with make_client() as client:
            client.ensure_running(allow_spawn=False)
            if type is None:
                types = handle_response(
                    client.request("GET", f"{kind.route}/types")
                )
                emit(types, human=lambda t: format_types(t, kind.name))
                return
            emit(type_fields(client, kind, type), human=format_fields)

    @app.command("list")
    def list_cmd(
        type: str | None = typer.Option(None, "--type", help="Only TYPE."),
        q: str | None = typer.Option(None, "--query", "-q", help="Name has."),
    ) -> None:
        """List saved entries by name."""
        params = {k: v for k, v in (("type", type), ("q", q)) if v}
        with make_client() as client:
            client.ensure_running(allow_spawn=False)
            r = client.request("GET", kind.route, params=params)
        emit(
            handle_response(r),
            human=lambda data: format_entries(data, kind.name),
        )

    @app.command("get")
    def get_cmd(
        name: str = typer.Argument(..., metavar="ID", help=ID_HELP),
        output: Output | None = OUTPUT,
    ) -> None:
        """Show an entry with secret values hidden."""
        with make_client() as client:
            client.ensure_running(allow_spawn=False)
            r = client.request("GET", entry_path(name))
        show(handle_response(r), output, format_entry)

    connection = kind.name == "connection"
    secret_option = (
        typer.Option(
            [],
            "--secret",
            help=(
                "KEY=env://VAR, KEY=op://vault/item/field, "
                "KEY=aws-sm://name#field, KEY=@FILE, or KEY for stdin."
            ),
        )
        if connection
        else SECRETS
    )
    interactive_option = typer.Option(
        False,
        "--interactive",
        hidden=not connection,
        help="Allow terminal prompts for missing fields and secrets.",
    )

    @app.command("create")
    def create_cmd(
        name: str | None = typer.Argument(None, help="The entry's name."),
        type: str | None = typer.Option(None, "--type", help="Its type."),
        sets: list[str] = SETS,
        secrets: list[str] = secret_option,
        interactive: bool = interactive_option,
        unsets: list[str] = UNSETS,
        file: str | None = FILE,
    ) -> None:
        """Save a new entry."""
        draft = load_draft(file) if file is not None else Draft()
        draft = apply_flags(draft, sets, secrets, unsets)
        draft.name = name or draft.name
        draft.type = type or draft.type
        if not draft.name:
            fail(
                f"name the entry: mirage {kind.name} create NAME", exit_code=2
            )
        if not draft.type:
            fail("give its type with --type", exit_code=2)
        with make_client() as client:
            client.ensure_running()
            spec = type_fields(client, kind, draft.type)
            prepare_fields(kind, draft, spec)
            key = f"{kind.name}/{draft.type}"
            optional = AT_MOST_ONE_CREDENTIAL.get(key)
            fill(
                draft,
                draft.name,
                spec,
                interactive or not connection,
                ONE_OF.get(key) or optional or (),
                optional=optional is not None,
            )
            r = client.request(
                "POST",
                kind.route,
                json={
                    "name": draft.name,
                    "type": draft.type,
                    "fields": draft.fields,
                },
            )
        emit(
            handle_response(r),
            human=lambda e: f"Saved {kind.noun} {e['name']}.",
        )

    @app.command(
        "update",
        help=(
            "Rotate credentials with --secret. Public settings stay fixed."
            if kind.name == "connection"
            else None
        ),
    )
    def update_cmd(
        name: str = typer.Argument(..., metavar="ID", help=ID_HELP),
        sets: list[str] = SETS,
        secrets: list[str] = secret_option,
        interactive: bool = interactive_option,
        unsets: list[str] = UNSETS,
        file: str | None = FILE,
    ) -> None:
        """Change an entry. Plain fields not named keep their values, as
        do sealed ones; --unset removes either."""
        with make_client() as client:
            client.ensure_running(allow_spawn=False)
            current = handle_response(client.request("GET", entry_path(name)))
            if not isinstance(current, dict):
                fail(f"{kind.noun} {name}: unexpected answer", exit_code=2)
            draft = (
                load_draft(file, read_sealed=False)
                if file is not None
                else Draft()
            )
            draft.fields = {**current.get("config", {}), **draft.fields}
            sealed = set(current.get("sealed", []))
            draft = apply_flags(draft, sets, secrets, unsets)
            for key in unsets:
                if key in sealed:
                    draft.fields[key] = None
            spec = type_fields(client, kind, str(current["type"]))
            prepare_fields(kind, draft, spec)
            for key, source in draft.secrets:
                draft.fields[key] = read_secret(
                    key, source, name, interactive or not connection
                )
            r = client.request(
                "PUT", entry_path(name), json={"fields": draft.fields}
            )
        emit(
            handle_response(r),
            human=lambda e: f"Updated {kind.noun} {e['name']}.",
        )

    @app.command("delete")
    def delete_cmd(
        name: str = typer.Argument(..., metavar="ID", help=ID_HELP),
        force: bool = typer.Option(
            False, "--force", help="Delete it even while a workspace uses it."
        ),
    ) -> None:
        """Permanently delete an entry and its credentials."""
        params = {"force": "true"} if force else None
        with make_client() as client:
            client.ensure_running(allow_spawn=False)
            r = client.request("DELETE", entry_path(name), params=params)
        if r.status_code == 409 and not force:
            error = error_of(r.text)
            if error and error.get("param") == "force":
                fail(
                    f"error 409: {error['message']}; "
                    "pass --force to delete it anyway",
                    2,
                )
        handle_response(r)
        typer.echo(f"Deleted {kind.noun} {name}.")

    return app


APPS: dict[str, typer.Typer] = {kind.name: kind_app(kind) for kind in KINDS}
