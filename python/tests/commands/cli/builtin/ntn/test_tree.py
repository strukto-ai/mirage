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

import pytest

from mirage import Workspace
from mirage.accessor.notion import NotionAccessor
from mirage.bridge.sync import handed
from mirage.commands.cli.builtin.ntn import NTN
from mirage.commands.spec.compile import compile_spec
from mirage.core.notion.config import NotionConfig
from mirage.io.types import materialize
from tests.fixtures.notion_workspace import PAGE, TOP

# The install of the lines refused before any call reaches Notion.
CONFIG = {"api_key": "secret"}

# Verbs the official CLI ships that a virtualized CLI deliberately does
# not: two are interactive browser flows, two manage the binary or a
# deploy target, and one uploads local files a session does not have.
OUT_OF_SCOPE = (
    "login",
    "logout",
    "update",
    "workers",
    "notion-as-code",
    "doctor",
)


def leaf(*path: str):
    node = NTN.spec
    for name in path:
        node = next(c for c in node.subcommands if c.name == name)
    return node


def test_tree_shape_matches_the_official_grammar():
    assert NTN.spec.name == "ntn"
    assert NTN.config_model is NotionConfig
    assert [g.name for g in NTN.spec.subcommands] == [
        "api",
        "auth",
        "datasources",
        "files",
        "pages",
        "whoami",
    ]
    assert [v.name for v in leaf("pages").subcommands] == [
        "get",
        "create",
        "edit",
        "trash",
    ]
    assert [v.name for v in leaf("datasources").subcommands] == [
        "query",
        "resolve",
    ]
    assert [v.name for v in leaf("auth").subcommands] == ["token"]


def test_no_invented_groups():
    # blocks, comments and search were mirage inventions; the official
    # CLI reaches those endpoints through `ntn api`, and so does mirage.
    names = {g.name for g in NTN.spec.subcommands}
    assert names.isdisjoint({"blocks", "comments", "search"})
    assert names.isdisjoint(OUT_OF_SCOPE)


def test_ids_are_positional():
    # Names are upstream's, verbatim, because they are what a missing
    # operand is refused by name with (integ/ntn_conformance.ts pins the
    # refusal against the real binary).
    named = {
        ("pages", "get"): "PAGE_ID",
        ("pages", "edit"): "PAGE_ID",
        ("pages", "trash"): "PAGE_ID",
        ("datasources", "query"): "ID_OR_URL",
        ("datasources", "resolve"): "ID",
    }
    for path, slot in named.items():
        node = leaf(*path)
        assert compile_spec(node).rest is None, path
        assert len(compile_spec(node).positional) == 1, path
        assert compile_spec(node).positional[0].names[0] == slot, path
        assert compile_spec(node).positional[0].nargs is None, path
        spellings = {opt.names[-1] for opt in compile_spec(node).options}
        assert "--page" not in spellings
        assert "--datasource" not in spellings


def test_api_path_is_optional_and_its_inputs_follow_it():
    # `ntn api` with no operand prints its help rather than refusing, so
    # its path slot must not be required; the inline inputs after it are
    # upstream's own variadic slot, as its usage line `[PATH] [INPUT]...`
    # names them.
    compiled = compile_spec(leaf("api"))
    assert [(slot.names[0], slot.nargs) for slot in compiled.positional] == [
        ("PATH", "?")
    ]
    assert compiled.rest is not None
    assert (compiled.rest.names[0], compiled.rest.nargs) == ("INPUT", "*")


def test_notion_version_is_env_backed():
    # Declared once on the shared option, so every verb that carries it
    # honors NOTION_API_VERSION identically.
    for path in (("pages", "get"), ("datasources", "query"), ("whoami",)):
        option = next(
            opt
            for opt in compile_spec(leaf(*path)).options
            if "--notion-version" in opt.names
        )
        assert option.env == "NOTION_API_VERSION", path
        assert option.metavar == "VERSION", path


def test_write_classification():
    assert not NTN.handlers["pages get"].write
    for verb in ("create", "edit", "trash"):
        assert NTN.handlers[
            " ".join(
                (
                    "pages",
                    verb,
                )
            )
        ].write
    assert not NTN.handlers["datasources query"].write
    assert not NTN.handlers["datasources resolve"].write
    assert not NTN.handlers["whoami"].write
    assert not NTN.handlers["auth token"].write


@pytest.mark.asyncio
@pytest.mark.parametrize("close_inside", [True, False])
async def test_context_closes_the_live_api_session(
    notion_workspace, close_inside
):
    with Workspace({}) as ws:
        ws.register_cli("ntn", NTN, notion_workspace.config())
        result = await ws.shell(f"ntn api v1/pages/{TOP}")
        assert result.exit_code == 0
        accessor = ws.clis()["ntn"].accessor
        assert isinstance(accessor, NotionAccessor)
        session = accessor.pool.get()
        if close_inside:
            await ws.close()
            assert session.closed
    await handed()
    assert session.closed


@pytest.mark.asyncio
async def test_invalid_options_never_reach_notion(notion_workspace):
    with Workspace({}) as ws:
        ws.register_cli("ntn", NTN, notion_workspace.config())
        for args in (
            "-X",
            "-d",
            "-z",
            "v1/search -X GET --method POST",
            "ls",
            "v1/users/me ls",
            "v1/users/me --help",
        ):
            result = await ws.shell(f"ntn api {args}")
            assert result.exit_code == 2
        assert (await ws.shell("ntn api help")).exit_code == 0
        abbreviated = await ws.shell(
            f"ntn pages edit --json --plai {TOP} --content X"
        )
        assert abbreviated.exit_code == 2
        message = await materialize(abbreviated.stderr)
        assert b"unexpected argument '--plai'" in message
        assert b"tip: a similar argument exists: '--plain'" in message
        assert b"Usage: ntn pages edit --json --plain <PAGE_ID>" in message
        edit = await ws.shell(
            f"ntn pages edit --json --plain {TOP} --content X"
        )
        assert edit.exit_code == 2
        stderr = await materialize(edit.stderr)
        assert b"'--json' cannot be used with '--plain'" in stderr
        assert await notion_workspace.run.requests() == []


@pytest.mark.asyncio
async def test_installed_tree_dispatches_pages_create(notion_workspace):
    ws = Workspace({})
    ws.register_cli("ntn", NTN, notion_workspace.config())
    io = await ws.shell(
        f"ntn pages create --content '# Hi' --parent page:{TOP}"
    )
    assert io.exit_code == 0
    printed = (await materialize(io.stdout)).decode()
    page = await notion_workspace.get("pages", printed.rstrip("\n"))
    assert printed == f"{page['id']}\n"
    assert page["parent"]["page_id"] == TOP
    await ws.close()


@pytest.mark.asyncio
async def test_page_id_is_taken_from_the_operand(notion_workspace):
    ws = Workspace({})
    ws.register_cli("ntn", NTN, notion_workspace.config())
    io = await ws.shell(f"ntn pages trash {TOP} --yes")
    assert io.exit_code == 0
    assert await notion_workspace.paths(PAGE, "PATCH") == [f"/v1/pages/{TOP}"]
    assert await notion_workspace.run.bodies("PATCH", PAGE) == [
        {"in_trash": True}
    ]
    await ws.close()


@pytest.mark.asyncio
async def test_malformed_filter_is_a_usage_error():
    ws = Workspace({})
    ws.register_cli("ntn", NTN, CONFIG)
    io = await ws.shell("ntn datasources query S1 --filter '{not json'")
    assert io.exit_code == 2
    assert (await materialize(io.stderr)) == b"--filter must be valid JSON\n"
    await ws.close()
