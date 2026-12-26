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
from typer.testing import CliRunner

from mirage.cli.config import _human_resolved, _human_table, app

runner = CliRunner()


def _isolate_home(monkeypatch, tmp_path):
    monkeypatch.setenv("MIRAGE_HOME", str(tmp_path))


def test_config_set_then_get(monkeypatch, tmp_path):
    _isolate_home(monkeypatch, tmp_path)
    r = runner.invoke(app, ["set", "port", "9314"])
    assert r.exit_code == 0
    r = runner.invoke(app, ["get", "port"])
    assert r.exit_code == 0
    assert "9314" in r.stdout


def test_config_list(monkeypatch, tmp_path):
    _isolate_home(monkeypatch, tmp_path)
    runner.invoke(app, ["set", "url", "http://a:1"])
    r = runner.invoke(app, ["list"])
    assert r.exit_code == 0
    assert "url" in r.stdout and "http://a:1" in r.stdout


def test_config_unset(monkeypatch, tmp_path):
    _isolate_home(monkeypatch, tmp_path)
    runner.invoke(app, ["set", "login_client_id", "mirage-cli"])
    runner.invoke(app, ["unset", "login_client_id"])
    r = runner.invoke(app, ["get", "login_client_id"])
    assert r.exit_code != 0


def test_config_get_unset_exits_nonzero(monkeypatch, tmp_path):
    _isolate_home(monkeypatch, tmp_path)
    r = runner.invoke(app, ["get", "jwt_issuer"])
    assert r.exit_code != 0


def test_config_set_rejects_unknown_key(monkeypatch, tmp_path):
    _isolate_home(monkeypatch, tmp_path)
    r = runner.invoke(app, ["set", "MIRAGE_HOME", "/x"])
    assert r.exit_code == 2


def test_config_set_unknown_key_message_is_clean(monkeypatch, tmp_path):
    _isolate_home(monkeypatch, tmp_path)
    r = runner.invoke(app, ["set", "nope", "/x"])
    assert r.exit_code == 2
    assert "unknown config key" in r.output
    assert not r.output.strip().startswith("'")


def test_config_list_malformed_toml_fails_cleanly(monkeypatch, tmp_path):
    _isolate_home(monkeypatch, tmp_path)
    (tmp_path / "config.toml").write_text("[daemon\nnot toml")
    r = runner.invoke(app, ["list"])
    assert r.exit_code == 2
    assert "malformed" in r.output
    assert "Traceback" not in r.output


@pytest.mark.parametrize(
    "line",
    [
        'auth_token "secret"',
        'auth_token = "secret" extra',
        'auth_token = "secret',
    ],
)
def test_config_rejects_malformed_tokens_privately(
    monkeypatch, tmp_path, line
):
    _isolate_home(monkeypatch, tmp_path)
    (tmp_path / "config.toml").write_text(f"[daemon]\n{line}\n")
    result = runner.invoke(app, ["list"])
    assert result.exit_code == 2
    assert "malformed" in result.output
    assert "secret" not in result.output


def test_config_list_warns_on_unknown_keys(monkeypatch, tmp_path):
    _isolate_home(monkeypatch, tmp_path)
    (tmp_path / "config.toml").write_text('[daemon]\ntypo_key = "x"\n')
    r = runner.invoke(app, ["list"])
    assert r.exit_code == 0
    assert "typo_key" in r.output
    assert "unknown" in r.output.lower()


def test_config_list_resolved_shows_origin(monkeypatch, tmp_path):
    _isolate_home(monkeypatch, tmp_path)
    monkeypatch.setenv("MIRAGE_DAEMON_PORT", "9314")
    r = runner.invoke(app, ["list", "--resolved"])
    assert r.exit_code == 0
    assert "9314" in r.output
    assert "MIRAGE_DAEMON_PORT" in r.output


@pytest.mark.parametrize("args", [["list", "--resolved"], ["get", "port"]])
def test_a_malformed_file_fails_each_read_cleanly(monkeypatch, tmp_path, args):
    _isolate_home(monkeypatch, tmp_path)
    (tmp_path / "config.toml").write_text("[daemon\nnot toml")
    r = runner.invoke(app, args)
    assert r.exit_code == 2
    assert "malformed" in r.output
    assert r.exception is None or isinstance(r.exception, SystemExit)


def test_the_terminal_forms_of_the_table_and_its_origins():
    assert _human_table({"port": "9100", "url": "http://a:1"}) == (
        "port = 9100\nurl = http://a:1"
    )
    resolved = {"port": {"value": "9100", "origin": "file"}}
    assert _human_resolved(resolved) == "port = 9100  (file)"


def test_config_list_resolved_masks_auth_token(monkeypatch, tmp_path):
    _isolate_home(monkeypatch, tmp_path)
    monkeypatch.setenv("MIRAGE_TOKEN", "supersecret")
    r = runner.invoke(app, ["list", "--resolved"])
    assert r.exit_code == 0
    assert "supersecret" not in r.output
    assert "***" in r.output
