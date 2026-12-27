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
from mirage.commands.cli.builtin.hf import HF
from mirage.commands.cli.builtin.hf.client import repo_type_of
from mirage.commands.cli.builtin.hf.env import env_cmd, version_cmd
from mirage.commands.cli.specs import cli_spec_for
from mirage.commands.errors import UsageError
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import UsageStyle
from mirage.core.hf_hub.client import HfAccountClient
from mirage.core.hf_hub.config import HfConfig
from mirage.io.types import materialize
from mirage.version import __version__
from tests.commands.cli.builtin.hf.conftest import ANON, leaf_args


@pytest.mark.asyncio
async def test_env_names_the_endpoint_and_whether_a_token_is_set():
    out, _ = await env_cmd(*leaf_args())
    text = (await materialize(out)).decode()
    assert "- endpoint: https://huggingface.co\n- token: set\n" in text
    out, _ = await env_cmd(*leaf_args(config=ANON))
    anonymous = await materialize(out)
    assert anonymous.endswith(b"- token: not set\n")
    out, _ = await env_cmd(*leaf_args(config=HfConfig(token="")))
    assert await materialize(out) == anonymous


@pytest.mark.parametrize("endpoint", ["", "  "])
def test_blank_hub_endpoint_is_refused_before_authentication(endpoint):
    with pytest.raises(
        ValueError, match="Hugging Face endpoint cannot be blank"
    ):
        HfAccountClient(HfConfig(endpoint=endpoint, token="hf_test"))


@pytest.mark.asyncio
async def test_version_names_the_program():
    out, _ = await version_cmd(*leaf_args())
    assert (
        await materialize(out)
        == f"hf version {__version__} (mirage)\n".encode()
    )


def test_registers_itself_under_the_head_word_hf():
    assert cli_spec_for("hf") is HF


def test_declares_a_config_model_because_it_is_an_account_cli():
    """An account CLI reaches a service and consults no mount, which is
    exactly what declaring a config_model and no mount says."""
    assert HF.config_model is HfConfig


def test_uses_the_click_dialect():
    assert HF.spec.usage_style is UsageStyle.CLICK


def test_the_verb_tree_is_the_one_upstream_offers():
    assert [c.name for c in HF.spec.subcommands] == [
        "auth",
        "repos",
        "repo-files",
        "download",
        "upload",
        "env",
        "version",
    ]


def test_repo_alias_and_repository_options():
    repos = next(
        group for group in HF.spec.subcommands if group.name == "repos"
    )
    assert repos.aliases == ("repo",)
    assert [leaf.name for leaf in repos.subcommands] == [
        "create",
        "delete-files",
        "tag",
    ]
    options = [
        name for arg in repos.subcommands[0].arguments for name in arg.names
    ]
    assert {"--type", "--repo-type", "--space-sdk"} <= set(options)
    assert "--space_sdk" not in options


def test_write_verbs_are_marked_write():
    assert HF.handlers["repos create"].write
    assert HF.handlers["repos delete-files"].write
    assert HF.handlers["repo-files delete"].write
    assert HF.handlers["upload"].write is True
    assert HF.handlers["download"].write is True
    assert HF.handlers["env"].write is False


def test_repo_type_defaults_to_model():
    assert repo_type_of(FlagView({})) == "model"


def test_repo_type_reads_the_flag():
    assert repo_type_of(FlagView({"repo_type": "dataset"})) == "dataset"


def test_repo_type_refuses_an_unknown_kind():
    with pytest.raises(UsageError):
        repo_type_of(FlagView({"repo_type": "bucket"}))


def test_the_install_client_is_the_account():
    assert HF.client is HfAccountClient


@pytest.mark.asyncio
async def test_click_help_uses_the_installed_name_at_each_level():
    ws = Workspace({})
    ws.register_cli("hub", HF, {})
    try:
        for line, usage in (
            ("hub --help", "hub [OPTIONS] [COMMAND] [ARGS]..."),
            ("hub repos -h", "hub repos [OPTIONS] [COMMAND] [ARGS]..."),
            ("hub repos tag -h", "hub repos tag [OPTIONS] COMMAND [ARGS]..."),
            (
                "hub download -h",
                "hub download [OPTIONS] REPO_ID [FILENAMES]...",
            ),
            ("hub repos create --help", "hub repos create [OPTIONS] REPO_ID"),
            (
                "hub repos delete-files -h",
                "hub repos delete-files [OPTIONS] REPO_ID PATTERNS...",
            ),
        ):
            result = await ws.shell(line)
            text = (await materialize(result.stdout)).decode()
            assert result.exit_code == 0
            assert text.splitlines()[0] == f"Usage: {usage}"
            assert "Options:" in text
            assert "-h, --help" in text
            if line == "hub --help":
                assert "Main commands:" in text
                assert "Help commands:" in text
                assert "$ hub download" in text
            if line == "hub repos create --help":
                assert "Arguments:\n  REPO_ID  [required]" in text
                assert "--space-sdk" in text
        manual = await ws.shell("man hub-download")
        assert manual.exit_code == 0
        assert (
            b"hub download [OPTIONS] REPO_ID [FILENAMES]..."
            in await materialize(manual.stdout)
        )
        missing = await ws.shell("hub repos create --private")
        assert missing.exit_code == 2
        assert b"REPO_ID" in await materialize(missing.stderr)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_format_conflicts_precede_click_help_and_argument_checks():
    ws = Workspace({})
    ws.register_cli("hub", HF, {})
    try:
        for line, message in (
            (
                "download --quiet -q",
                "'--quiet' and '-q' are mutually exclusive.",
            ),
            (
                "auth whoami -q --quiet --help",
                "'-q' and '--quiet' are mutually exclusive.",
            ),
            (
                "auth whoami --json --json",
                "'--json' and '--json' are mutually exclusive.",
            ),
            (
                "auth whoami --format json --format=agent",
                "'--format' and '--format' are mutually exclusive.",
            ),
            (
                "auth whoami --json --format=bad",
                "'--json' and '--format' are mutually exclusive.",
            ),
            ("auth whoami --format", "Option '--format' requires a value."),
            (
                "auth whoami --format=bad -q",
                "Invalid value for '--format': 'bad'. "
                "Valid values: agent, auto, human, json, quiet.",
            ),
        ):
            result = await ws.shell(f"hub {line}")
            assert result.exit_code == 2
            assert await result.stdout_str() == ""
            assert await result.stderr_str() == f"Error: {message}\n"
        bundled = await ws.shell("hub auth whoami -qq")
        assert bundled.exit_code == 2
        assert "Error: No such option '-q'." in await bundled.stderr_str()
        literal = await ws.shell("hub download --help -- --quiet -q")
        assert literal.exit_code == 0
        assert (await literal.stdout_str()).startswith("Usage: hub download")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_click_errors_use_the_installed_name_and_supported_tree():
    ws = Workspace({})
    ws.register_cli("hub", HF, {})
    try:
        for command in (
            "hub",
            "hub auth",
            "hub repos",
            "hub repos tag",
            "hub repo-files",
            *(f"hub {path}" for path in HF.handlers),
        ):
            result = await ws.shell(f"{command} --zz-mirage-invalid")
            error = (await materialize(result.stderr)).decode()
            assert result.exit_code == 2
            assert not await materialize(result.stdout)
            assert error.startswith(f"Usage: {command} [OPTIONS]")
            assert f"Try '{command} --help' for help." in error
            assert "Error: No such option '--zz-mirage-invalid'." in error
            if command != "hub":
                assert f"Run '{command} --help' for full details." in error
        for line, expected in (
            ("repos bogus", "Error: No such command 'bogus'."),
            (
                "download --type",
                "Error: Option '--type' requires an argument.",
            ),
            ("download --max-workers x", "'x' is not a valid integer."),
            (
                "repos create --type bad",
                "'bad' is not one of 'model', 'dataset', 'space'.",
            ),
            (
                "repos create --private=x",
                "Error: Option '--private' does not take a value.",
            ),
            ("repos create --space_sdk", "Did you mean: --space-sdk?"),
        ):
            result = await ws.shell(f"hub {line}")
            assert result.exit_code == 2
            assert expected in (await materialize(result.stderr)).decode()
    finally:
        await ws.close()
