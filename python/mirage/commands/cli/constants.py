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
from importlib.resources import files

from mirage.commands.cli.graphql.constants import NAME as GRAPHQL_CLI
from mirage.commands.cli.mcp.constants import NAME as MCP_CLI
from mirage.commands.cli.openapi.constants import NAME as OPENAPI_CLI
from mirage.commands.spec.types import Argument

VERSION_OPTION = Argument(
    "--version", action="store_true", help="Print version"
)
CLAP_VERSION_OPTION = Argument(
    "-V", "--version", action="store_true", help="Print version"
)

# These names require a source document or a server to build their CLI.
SOURCE_CLIS = frozenset({GRAPHQL_CLI, MCP_CLI, OPENAPI_CLI})

# A CLI's earlier name, which a config may still give.
CLI_ALIASES = {"office": "officecli"}

# git prints usage errors at tree levels with exit 129; leaf spec errors
# keep the GNU exit-2 machinery they already ride.
USAGE_EXIT = 129

# git exits 0 when `-h` asks for a verb's usage block, which it prints on
# stdout; the same block printed as a refusal keeps USAGE_EXIT (git 2.56).
HELP_EXIT = 0

# clap exits 2 for a usage error at every level of its tree, agreeing
# with argparse by coincidence rather than by lineage. It lives here
# rather than beside the refusal renderers because the walk reads it
# too, and the walk cannot import a module that reaches the workspace.
CLAP_EXIT = 2
CLICK_EXIT = 2

# poppler-utils' readers exit 99 for a command line they refuse, and
# print their help page on stderr (poppler 25.03.0).
POPPLER_EXIT = 99

# The environment variable carrying an install's config to a script CLI
# (JSON). Deliberately not MIRAGE_CONFIG: that one already names the
# workspace config file for the server and mcp entry points, and a
# script CLI that shells back into mirage must not find a config blob
# where a path belongs.
CLI_CONFIG_ENV = "MIRAGE_CLI_CONFIG"

# The headings over the schemas a flag-mode and a JSON-mode leaf's help
# ends with.
FLAG_SCHEMA_HEADING = "JSON options"
JSON_SCHEMA_HEADING = "JSON arguments"


def _git_table(resource: str) -> dict[str, tuple[str, ...]]:
    rows = json.loads(files(__package__).joinpath(resource).read_bytes())
    return {verb: tuple(values) for verb, values in rows.items()}


# git's own long options for each parse-options verb mirage implements, in
# git's table order and its `--[no-]` notation, captured from
# `git <verb> --help-all` on git 2.56.0 (config's legacy table from its
# usage listing, on git 2.50.1). Under git's usage style a leaf resolves an
# abbreviated long option against its verb's table the way parse-options
# does, so a prefix git finds ambiguous is refused even where mirage
# declares only one of the options it could be. A git verb with no table
# (log, show, diff, rev-list, diff-tree: the revision walkers) takes whole
# words only, as git's revision parser does.
GIT_LONG_OPTIONS = _git_table("git_long_options.json")

# The verbs whose line git's revision parser reads, and the options it
# takes a value for there, which it refuses in its own words rather than
# parse-options' (git 2.50.1).
GIT_WALKERS = ("log", "reflog", "reflog show", "rev-list", "shortlog", "show")
GIT_WALK_VALUES = frozenset(
    (
        "--after",
        "--author",
        "--before",
        "--committer",
        "--date",
        "--diff-merges",
        "--exclude",
        "--glob",
        "--grep",
        "--max-count",
        "--since",
        "--skip",
        "--until",
    )
)

# The synopsis lines git's usage block opens with, keyed like
# GIT_LONG_OPTIONS ("" is the bare `git`). git's own lines, pinned on git
# 2.47.3 (branch's on 2.56.0), cut down to the forms mirage implements; the
# option rows under them are rendered from each leaf's spec, so the block
# never lists what mirage would refuse. A line holding a newline is one git
# wraps itself.
GIT_SYNOPSES = _git_table("git_synopses.json")

# parse-options' layout for an option row: the description starts at
# column 26, two past the 24 its spellings may fill; spellings reaching
# column 26 or further put the description on a line of its own.
GIT_USAGE_WIDTH = 24
GIT_USAGE_GAP = 2

# What cobra and argparse exit with for a line they refuse.
COBRA_EXIT = 1

# tvly exits 2 for every refusal commander raises (src/cli.ts maps each
# CommanderError to it); commander left alone exits 1.
COMMANDER_EXIT = 2

ARGPARSE_EXIT = 2

HELP_SWITCH = "-h"
