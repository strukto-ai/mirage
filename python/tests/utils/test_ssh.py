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

from pathlib import Path
from typing import Any

import asyncssh
import pytest

from mirage.machine.ssh.config import SSHMachineConfig
from mirage.utils.ssh import connect_options

KEYS = {
    name: asyncssh.generate_private_key("ssh-ed25519")
    for name in ("KEPT", "GONE", "CA")
}


def _options(**given: Any) -> dict[str, Any]:
    return connect_options(
        SSHMachineConfig(host="dev", **given),
        match_known_hosts=asyncssh.match_known_hosts,
    )


def test_an_alias_alone_leaves_the_rest_to_the_client():
    assert _options(hostname="") == _options()
    assert _options() == {
        "host": "dev",
        "known_hosts": None,
        "connect_timeout": 30,
        "login_timeout": 30,
    }


def test_the_address_port_and_user_given_are_the_ones_asked_for():
    options = _options(
        hostname="10.0.0.1", port=2222, username="admin", timeout=5
    )
    asked = [options[name] for name in ("host", "port", "username")]
    assert asked == ["10.0.0.1", 2222, "admin"]
    assert options["connect_timeout"] == options["login_timeout"] == 5


def test_an_inline_key_follows_the_expanded_identity_file():
    path = "~/.ssh/id_ed25519"
    options = _options(identity_file=path, private_key="key-text")
    assert options["client_keys"] == [
        str(Path(path).expanduser()),
        b"key-text",
    ]


def test_a_private_key_is_offered_with_no_agent_or_kerberos():
    options = _options(private_key="key-text", ssh_config=False)
    assert options["client_keys"] == [b"key-text"]
    assert (options["agent_path"], options["gss_host"]) == (None, None)
    assert options["config"] == []


def test_an_identity_file_limits_the_agent_to_its_own_key(tmp_path):
    key, public = tmp_path / "id", tmp_path / "id.pub"
    whole = _options(identity_file=str(key))
    assert whole["client_keys"] == [str(key)]
    assert not {"agent_identities", "ignore_encrypted"} & whole.keys()
    public.write_text("public")
    limited = _options(identity_file=str(key))
    assert limited["agent_identities"] == [str(public)]
    assert limited["ignore_encrypted"] is True


# A revoked key or certificate authority leaves the trusted ones; a key
# revoked for a port stays revoked when asyncssh falls back to the bare
# name; and a revocation whose pattern excludes the host says nothing.
@pytest.mark.parametrize(
    ("lines", "asked", "trusted", "authorities", "revoked"),
    [
        (
            [
                "dev KEPT",
                "dev GONE",
                "@revoked * GONE",
                "@cert-authority dev CA",
            ],
            ("dev", "", None),
            ["KEPT"],
            ["CA"],
            ["GONE"],
        ),
        (
            ["dev KEPT", "@cert-authority dev CA", "@revoked * CA"],
            ("dev", "", None),
            ["KEPT"],
            [],
            ["CA"],
        ),
        (
            ["dev KEPT", "@revoked [dev]:2222 KEPT"],
            ("dev", "", 2222),
            [],
            [],
            ["KEPT"],
        ),
        (
            ["dev KEPT", "@revoked [dev]:2222 KEPT"],
            ("dev", "", None),
            ["KEPT"],
            [],
            [],
        ),
        (
            ["[dev]:2222 KEPT", "@revoked *,![dev]:2222 KEPT"],
            ("dev", "192.0.2.1", 2222),
            ["KEPT"],
            [],
            [],
        ),
    ],
)
def test_known_hosts_trusts_what_it_lists_and_does_not_revoke(
    tmp_path, lines, asked, trusted, authorities, revoked
):
    known = tmp_path / "known_hosts"
    with known.open("wb") as file:
        for line in lines:
            pattern, _, name = line.rpartition(" ")
            file.write(pattern.encode() + b" ")
            file.write(KEYS[name].export_public_key())
    match = _options(known_hosts=str(known))["known_hosts"]
    names = {key.public_data: name for name, key in KEYS.items()}
    found = [
        [names[key.public_data] for key in part] for part in match(*asked)[:3]
    ]
    assert found == [trusted, authorities, revoked]
