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

import importlib.metadata
import logging

from mirage.commands.cli.constants import SOURCE_CLIS
from mirage.commands.cli.graphql.constants import NAME as GRAPHQL_CLI
from mirage.commands.cli.mcp.constants import NAME as MCP_CLI
from mirage.commands.cli.openapi.constants import NAME as OPENAPI_CLI
from mirage.commands.cli.types import CLI
from mirage.utils.loader import load_attr

logger = logging.getLogger(__name__)

# Named CLI trees the YAML ``tools:`` section resolves against
# (``source: {cli: slack}`` looks up "slack" here). User programs register through
# register_cli_spec before the workspace loads.
CLI_SPECS: dict[str, CLI] = {}

# Bundled program trees, resolved lazily like the VFS registry:
# the modules pull optional extras (himalaya needs the email stack), so
# they must not import until the name is actually requested.
BUILTIN_CLI_SPECS: dict[str, str] = {
    "ast-grep": "mirage.commands.cli.builtin.ast_grep:AST_GREP",
    "airtable": "mirage.commands.cli.builtin.airtable:AIRTABLE",
    "discord": "mirage.commands.cli.builtin.discord:DISCORD",
    "gh": "mirage.commands.cli.builtin.gh:GH",
    "git": "mirage.commands.cli.builtin.git:GIT",
    "gws": "mirage.commands.cli.builtin.gws:GWS",
    "hf": "mirage.commands.cli.builtin.hf:HF",
    "himalaya": "mirage.commands.cli.builtin.himalaya:HIMALAYA",
    "hubspot": "mirage.commands.cli.builtin.hubspot:HUBSPOT",
    "linear": "mirage.commands.cli.builtin.linear:LINEAR",
    "ntn": "mirage.commands.cli.builtin.ntn:NTN",
    "officecli": "mirage.commands.cli.builtin.office:OFFICECLI",
    "pdfinfo": "mirage.commands.cli.builtin.pdf:PDFINFO",
    "pdftotext": "mirage.commands.cli.builtin.pdf:PDFTOTEXT",
    "search": "mirage.commands.cli.builtin.search:SEARCH",
    "slack": "mirage.commands.cli.builtin.slack:SLACK",
    "trello": "mirage.commands.cli.builtin.trello:TRELLO",
    "tvly": "mirage.commands.cli.builtin.tvly:TVLY",
}

# Any package can ship a CLI by declaring, in its own pyproject.toml::
#
#     [project.entry-points."mirage.clis"]
#     jira = "mypackage.clis:JIRA"
#
# The entry point must resolve to a CLI tree. Builtin, explicitly
# registered and reserved source names win over entry points,
# mirroring the ``mirage.vfs`` group.
ENTRY_POINT_GROUP = "mirage.clis"
_ENTRY_POINT_SPECS: dict[str, str] = {}
_entry_points_loaded = False


def _load_ref(ref: str) -> CLI:
    spec = load_attr(ref)
    if not isinstance(spec, CLI):
        raise TypeError(f"CLI ref {ref!r} is not a CLI")
    return spec


def _load_entry_point_clis() -> None:
    global _entry_points_loaded
    if _entry_points_loaded:
        return
    _entry_points_loaded = True
    for ep in importlib.metadata.entry_points(group=ENTRY_POINT_GROUP):
        if (
            ep.name in CLI_SPECS
            or ep.name in BUILTIN_CLI_SPECS
            or ep.name in SOURCE_CLIS
        ):
            logger.debug("entry point %r shadowed by existing CLI", ep.name)
            continue
        _ENTRY_POINT_SPECS[ep.name] = ep.value


def register_cli_spec(spec: CLI) -> None:
    """Make a CLI resolvable by name from YAML.

    Args:
        spec (CLI): a program tree; its root ``name`` is the key.
    """
    if spec.spec.name == GRAPHQL_CLI:
        raise ValueError("CLI spec 'graphql' is reserved for source.graphql")
    if spec.spec.name == MCP_CLI:
        raise ValueError(
            f"CLI spec {MCP_CLI!r} is reserved for MCP servers; build one "
            "with mcp_cli"
        )
    if spec.spec.name == OPENAPI_CLI:
        raise ValueError(
            f"CLI spec {OPENAPI_CLI!r} is reserved for OpenAPI specs; build "
            "one with openapi_cli"
        )
    if spec.spec.name in CLI_SPECS or spec.spec.name in BUILTIN_CLI_SPECS:
        raise ValueError(f"CLI spec {spec.spec.name!r} is already registered")
    CLI_SPECS[spec.spec.name] = spec


def unregister_cli_spec(name: str) -> None:
    """Remove a named CLI from the YAML lookup.

    Args:
        name (str): the spec's root name.
    """
    if name not in CLI_SPECS:
        raise KeyError(f"CLI spec {name!r} is not registered")
    del CLI_SPECS[name]


def known_cli_names() -> list[str]:
    """Every name ``cli_spec_for`` resolves without a reference:
    registered, builtin and installed. Generated CLIs need their source."""
    _load_entry_point_clis()
    return sorted({*CLI_SPECS, *BUILTIN_CLI_SPECS, *_ENTRY_POINT_SPECS})


def cli_spec_for(name: str) -> CLI:
    """Resolve a YAML ``cli:`` value to its program tree, fail loud.

    Resolution order mirrors ``build_vfs``: registered names, then
    builtins, then a direct loader reference, then ``mirage.clis``
    entry points from installed packages. A value containing ``:`` is
    the reference form, pointing straight at a CLI attribute as
    ``"./my_cli.py:PAGER"`` (script file) or ``"mypackage.clis:JIRA"``
    (module dotpath).

    Args:
        name (str): registered/builtin/entry-point name, or a
            ``"source:ATTR"`` reference.
    """
    if name == GRAPHQL_CLI:
        raise ValueError("cli 'graphql' needs a document in source.graphql")
    if name == MCP_CLI:
        raise ValueError(
            f"cli {MCP_CLI!r} is built from its server: await mcp_cli(config)"
        )
    if name == OPENAPI_CLI:
        raise ValueError(
            f"cli {OPENAPI_CLI!r} is built from its spec: await "
            "openapi_cli(config)"
        )
    if name in CLI_SPECS:
        return CLI_SPECS[name]
    if name == "office":
        name = "officecli"
    if name in BUILTIN_CLI_SPECS:
        return _load_ref(BUILTIN_CLI_SPECS[name])
    if ":" in name:
        return _load_ref(name)
    _load_entry_point_clis()
    if name in _ENTRY_POINT_SPECS:
        return _load_ref(_ENTRY_POINT_SPECS[name])
    known = ", ".join(
        sorted({*CLI_SPECS, *BUILTIN_CLI_SPECS, *_ENTRY_POINT_SPECS})
    )
    raise ValueError(
        f"unknown cli {name!r} (known: {known or 'none registered'})"
    )
