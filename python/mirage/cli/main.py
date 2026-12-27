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

import os
import sys
from copy import copy
from functools import cache

import httpx
import typer

from mirage.cli.client import DaemonUnreachable, request_failed
from mirage.cli.credentials import ContextError, LoginError
from mirage.cli.env import ENV_CONTEXT
from mirage.cli.settings import is_local_url
from mirage.server.daemon_config import DaemonConfigError
from mirage.utils.loader import load_attr
from mirage.version import __version__

_COMMANDS = {
    "api": "mirage.cli.api:api_cmd",
    "mcp": "mirage.cli.mcp:mcp_cmd",
    "rpc": "mirage.cli.rpc:rpc_cmd",
    "ssh-proxy": "mirage.cli.ssh:ssh_proxy_cmd",
    "codex-exec": "mirage.cli.ssh:codex_exec_cmd",
    "login": "mirage.cli.login:login_cmd",
    "logout": "mirage.cli.login:logout_cmd",
    "whoami": "mirage.cli.login:whoami_cmd",
}
_WORKSPACE_GROUPS = {
    "workspace": "mirage.cli.workspace:app",
    "shell": "mirage.cli.shell:app",
    "policy": "mirage.cli.policy:app",
}
_DAEMON_GROUPS = {
    "daemon": "mirage.cli.daemon:app",
    "context": "mirage.cli.login:context_app",
}
_SUBGROUPS = {
    "workspace": {
        "shell": "mirage.cli.shell:app",
        "vfs": "mirage.cli.vfs:app",
        "session": "mirage.cli.session:app",
        "settings": "mirage.cli.workspace:settings_app",
        "tools": "mirage.cli.tools:app",
    },
    "daemon": {"config": "mirage.cli.config:app"},
}


def _resolve_version(show: bool) -> None:
    if show:
        typer.echo(__version__)
        raise typer.Exit()


def root(
    context: str | None = typer.Option(
        None,
        "--context",
        help="Run this one command in another context; "
        "$MIRAGE_CONTEXT does the same.",
    ),
    version: bool = typer.Option(
        False,
        "--version",
        "-V",
        is_eager=True,
        callback=_resolve_version,
        help="Show the installed version and exit.",
    ),
) -> None:
    """Mirage daemon CLI: manage workspaces and run shell lines."""
    if context:
        os.environ[ENV_CONTEXT] = context


def _command_path(argv: list[str]) -> tuple[str, str]:
    """Find the command and child for import selection. Typer parses argv.

    Args:
        argv (list[str]): The arguments after the program name.
    """
    args = iter(argv)
    for arg in args:
        if arg == "--context":
            next(args, None)
        elif not arg.startswith("--context="):
            command = next(args, "") if arg == "--" else arg
            child = next(args, "")
            return command, next(args, "") if child == "--" else child
    return "", ""


def _build_group(name: str, target: str, child: str) -> typer.Typer:
    children = _SUBGROUPS.get(name, {})
    if child in children:
        selected = typer.Typer(no_args_is_help=True)
        selected.add_typer(load_attr(children[child]), name=child)
        return selected

    group: typer.Typer = load_attr(target)
    if not children or any(
        command.name == child for command in group.registered_commands
    ):
        return group

    group = copy(group)
    group.registered_groups = group.registered_groups.copy()
    for child_name, child_target in children.items():
        group.add_typer(load_attr(child_target), name=child_name)
    return group


def _build_program(command: str = "", child: str = "") -> typer.Typer:
    app = typer.Typer(
        name="mirage",
        help="Mirage daemon CLI: manage workspaces and run shell lines.",
        no_args_is_help=True,
        callback=root,
    )
    if command in ("--version", "-V"):
        return app
    groups: dict[str, str | typer.Typer] = {
        **_WORKSPACE_GROUPS,
        **_DAEMON_GROUPS,
    }
    if command not in _COMMANDS and command not in groups:
        groups = {
            **_WORKSPACE_GROUPS,
            **load_attr("mirage.cli.connections:APPS"),
            **_DAEMON_GROUPS,
        }
        if command not in groups:
            command = child = ""

    for name, target in _COMMANDS.items():
        if not command or command == name:
            context_settings = (
                {"allow_extra_args": True, "ignore_unknown_options": True}
                if name == "api"
                else None
            )
            app.command(name, context_settings=context_settings)(
                load_attr(target)
            )

    for name, group in groups.items():
        if not command or command == name:
            if isinstance(group, str):
                group = _build_group(name, group, child)
            app.add_typer(group, name=name)
    return app


app: typer.Typer


@cache
def __getattr__(name: str) -> typer.Typer:
    if name == "app":
        return _build_program()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def main(argv: list[str] | None = None) -> None:
    """Entry point that turns config and context errors into clean
    exit-2 lines and daemon, transport, and login failures into exit-1 lines.

    Args:
        argv (list[str] | None): the arguments after the program name;
            the process's own when None.
    """
    try:
        args = sys.argv[1:] if argv is None else argv
        path = sys.argv[0] if sys.argv else ""
        base = os.path.basename(path)
        package = getattr(sys.modules.get("__main__"), "__package__", None)
        names = [base]
        if package:
            stem = os.path.splitext(base)[0]
            module = package if stem == "__main__" else f"{package}.{stem}"
            names.append(f"python -m {module}")
        completing = any(
            os.environ.get(f"_{n.replace('-', '_').upper()}_COMPLETE")
            for n in names
            if n
        )
        if completing:
            _build_program()(args=argv)
        else:
            _build_program(*_command_path(args))(args=argv)
    except (DaemonConfigError, ContextError) as e:
        typer.echo(str(e), err=True)
        raise SystemExit(2) from e
    except (DaemonUnreachable, LoginError) as e:
        typer.echo(str(e), err=True)
        raise SystemExit(1) from e
    except httpx.TransportError as e:
        url = e.request.url
        if is_local_url(str(url)):
            raise
        typer.echo(str(request_failed(url)), err=True)
        raise SystemExit(1) from e


if __name__ == "__main__":
    main()
