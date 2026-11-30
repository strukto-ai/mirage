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

import asyncio
from unittest.mock import AsyncMock, Mock

import asyncssh
import pytest

from mirage.accessor.ssh import SSHAccessor, _connect_kwargs
from mirage.vfs.ssh.config import SSHConfig


def test_connect_kwargs_overrides():
    cfg = SSHConfig(
        host="dev",
        hostname="10.0.0.1",
        port=2222,
        username="admin",
        identity_file="~/.ssh/custom.pem",
    )
    kw = _connect_kwargs(cfg)
    assert kw["host"] == "10.0.0.1"
    assert kw["port"] == 2222
    assert kw["username"] == "admin"
    assert "agent_path" not in kw


def test_connect_kwargs_defaults():
    kw = _connect_kwargs(SSHConfig(host="dev"))
    assert kw["host"] == "dev"
    assert "port" not in kw
    assert "username" not in kw
    assert kw["known_hosts"] is None
    assert kw["login_timeout"] == 30
    assert not {"agent_path", "gss_host", "config"} & kw.keys()


def test_connect_kwargs_trust_the_unrevoked_keys_known_hosts_lists(tmp_path):
    kept = asyncssh.generate_private_key("ssh-ed25519")
    revoked = asyncssh.generate_private_key("ssh-ed25519")
    ca = asyncssh.generate_private_key("ssh-ed25519")
    known = tmp_path / "known_hosts"
    known.write_bytes(
        b"dev "
        + kept.export_public_key()
        + b"dev "
        + revoked.export_public_key()
        + b"@revoked * "
        + revoked.export_public_key()
        + b"@cert-authority dev "
        + ca.export_public_key()
    )
    kw = _connect_kwargs(SSHConfig(host="dev", known_hosts=str(known)))
    trusted, ca_keys, revoked_keys, *_ = kw["known_hosts"]("dev", "", None)
    assert [k.public_data for k in trusted] == [kept.public_data]
    assert [k.public_data for k in ca_keys] == [ca.public_data]
    assert [k.public_data for k in revoked_keys] == [revoked.public_data]


def test_connect_kwargs_password_and_passphrase():
    cfg = SSHConfig(
        host="dev", password="pw", identity_file="~/k", passphrase="pp"
    )
    kw = _connect_kwargs(cfg)
    assert kw["password"] == "pw"
    assert kw["passphrase"] == "pp"


def test_connect_kwargs_take_a_private_key_as_its_text():
    kw = _connect_kwargs(
        SSHConfig(host="dev", private_key="key-text", passphrase="pp")
    )
    assert kw["client_keys"] == [b"key-text"]
    assert kw["passphrase"] == "pp"


def test_connect_kwargs_offer_a_private_key_with_no_agent_or_kerberos():
    kw = _connect_kwargs(SSHConfig(host="dev", private_key="key-text"))
    assert kw["agent_path"] is None
    assert kw["gss_host"] is None
    assert "config" not in kw


def test_connect_kwargs_leave_out_the_ssh_config_file():
    assert (
        _connect_kwargs(SSHConfig(host="dev", ssh_config=False))["config"]
        == []
    )


def test_an_identity_file_limits_the_agent_to_its_own_key(tmp_path):
    key = tmp_path / "id"
    key.write_text("private")
    (tmp_path / "id.pub").write_text("public")
    kw = _connect_kwargs(SSHConfig(host="dev", identity_file=str(key)))
    assert kw["agent_identities"] == [str(tmp_path / "id.pub")]
    assert kw["ignore_encrypted"] is True


def test_an_identity_file_without_its_public_key_leaves_the_agent_whole(
    tmp_path,
):
    kw = _connect_kwargs(
        SSHConfig(host="dev", identity_file=str(tmp_path / "id"))
    )
    assert not {"agent_identities", "ignore_encrypted"} & kw.keys()


def test_a_passphrase_protected_openssh_key_loads(tmp_path):
    key = asyncssh.generate_private_key("ssh-ed25519")
    path = tmp_path / "id"
    path.write_bytes(key.export_private_key("openssh", passphrase="pp"))
    options = asyncssh.SSHClientConnectionOptions(
        **_connect_kwargs(
            SSHConfig(host="dev", identity_file=str(path), passphrase="pp")
        )
    )
    assert options.client_keys


def test_connect_kwargs_passphrase_rides_the_identity_file():
    kw = _connect_kwargs(SSHConfig(host="dev", passphrase="pp"))
    assert "passphrase" not in kw
    assert "password" not in kw


@pytest.mark.asyncio
async def test_ssh_shares_one_connection_and_closes_it_once(monkeypatch):
    entered, release = asyncio.Event(), asyncio.Event()
    client = Mock()

    async def start():
        entered.set()
        await release.wait()
        return client

    conn = Mock(
        start_sftp_client=AsyncMock(side_effect=start),
        wait_closed=AsyncMock(),
        is_closed=Mock(return_value=False),
    )
    connect = AsyncMock(return_value=conn)
    monkeypatch.setattr("mirage.accessor.ssh.asyncssh.connect", connect)
    accessor = SSHAccessor(SSHConfig(host="unused"))
    first = asyncio.create_task(accessor.sftp())
    await entered.wait()
    second = asyncio.create_task(accessor.sftp())
    release.set()
    assert await first is await second is client
    await asyncio.gather(accessor.close(), accessor.close())
    connect.assert_awaited_once()
    conn.close.assert_called_once()
    conn.wait_closed.assert_awaited_once()


@pytest.mark.asyncio
async def test_ssh_reconnects_after_the_connection_ends(monkeypatch):
    # The server or the network ending the connection leaves its SFTP
    # channel dead; the next call connects afresh. Mirrors the
    # TypeScript accessor's `close` listener.
    dead, fresh = Mock(), Mock()
    old = Mock(
        start_sftp_client=AsyncMock(return_value=dead),
        is_closed=Mock(return_value=False),
    )
    new = Mock(
        start_sftp_client=AsyncMock(return_value=fresh),
        is_closed=Mock(return_value=False),
    )
    connect = AsyncMock(side_effect=[old, new])
    monkeypatch.setattr("mirage.accessor.ssh.asyncssh.connect", connect)
    accessor = SSHAccessor(SSHConfig(host="unused"))
    assert await accessor.sftp() is dead
    old.is_closed.return_value = True
    assert await accessor.sftp() is fresh
    assert connect.await_count == 2


@pytest.mark.asyncio
async def test_ssh_failed_start_closes_through_repeated_cancellation(
    monkeypatch,
):
    entered, closing, release = (asyncio.Event() for _ in range(3))

    async def start():
        entered.set()
        await asyncio.Event().wait()

    async def wait_closed():
        closing.set()
        await release.wait()

    conn = Mock(
        start_sftp_client=AsyncMock(side_effect=start),
        wait_closed=AsyncMock(side_effect=wait_closed),
    )
    monkeypatch.setattr(
        "mirage.accessor.ssh.asyncssh.connect", AsyncMock(return_value=conn)
    )
    accessor = SSHAccessor(SSHConfig(host="unused"))
    task = asyncio.create_task(accessor.sftp())
    await entered.wait()
    task.cancel()
    await closing.wait()
    task.cancel()
    await asyncio.sleep(0)
    assert not task.done()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    await accessor.close()
    assert accessor._conn is None
    conn.close.assert_called_once()
    conn.wait_closed.assert_awaited_once()


def _streaming(read):
    process = Mock(
        stdout=Mock(read=AsyncMock(side_effect=read)),
        wait_closed=AsyncMock(),
    )
    conn = Mock(
        start_sftp_client=AsyncMock(return_value=Mock()),
        create_process=AsyncMock(return_value=process),
        is_closed=Mock(return_value=False),
    )
    return conn, process


@pytest.mark.asyncio
async def test_run_stream_discards_errors_and_closes_when_drained(monkeypatch):
    conn, process = _streaming([b"a\n", b"b\n", b""])
    monkeypatch.setattr(
        "mirage.accessor.ssh.asyncssh.connect", AsyncMock(return_value=conn)
    )
    accessor = SSHAccessor(SSHConfig(host="unused"))
    chunks = [chunk async for chunk in accessor.run_stream("tail -f x")]
    assert chunks == [b"a\n", b"b\n"]
    kwargs = conn.create_process.await_args.kwargs
    assert kwargs["stdin"] is asyncssh.DEVNULL
    assert kwargs["stderr"] is asyncssh.DEVNULL
    process.close.assert_called_once()
    process.wait_closed.assert_awaited_once()


@pytest.mark.asyncio
async def test_run_stream_closes_when_a_waiting_read_is_cancelled(
    monkeypatch,
):
    waiting = asyncio.Event()

    async def read(size):
        waiting.set()
        await asyncio.Event().wait()

    conn, process = _streaming(read)
    monkeypatch.setattr(
        "mirage.accessor.ssh.asyncssh.connect", AsyncMock(return_value=conn)
    )
    accessor = SSHAccessor(SSHConfig(host="unused"))
    stream = accessor.run_stream("tail -f x")
    task = asyncio.create_task(anext(stream))
    await waiting.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    process.close.assert_called_once()
    process.wait_closed.assert_awaited_once()


def test_a_key_revoked_for_a_port_stays_revoked_on_the_bare_name_fallback(
    tmp_path,
):
    key = asyncssh.generate_private_key("ssh-ed25519")
    known = tmp_path / "known_hosts"
    known.write_bytes(
        b"dev "
        + key.export_public_key()
        + b"@revoked [dev]:2222 "
        + key.export_public_key()
    )
    match = _connect_kwargs(SSHConfig(host="dev", known_hosts=str(known)))[
        "known_hosts"
    ]
    trusted, _, revoked, *_ = match("dev", "", 2222)
    assert trusted == []
    assert [k.public_data for k in revoked] == [key.public_data]
    trusted, *_ = match("dev", "", None)
    assert [k.public_data for k in trusted] == [key.public_data]


def test_a_port_revocation_the_host_name_excludes_does_not_apply(tmp_path):
    key = asyncssh.generate_private_key("ssh-ed25519")
    known = tmp_path / "known_hosts"
    known.write_bytes(
        b"[dev]:2222 "
        + key.export_public_key()
        + b"@revoked *,![dev]:2222 "
        + key.export_public_key()
    )
    match = _connect_kwargs(SSHConfig(host="dev", known_hosts=str(known)))[
        "known_hosts"
    ]
    trusted, *_ = match("dev", "192.0.2.1", 2222)
    assert [k.public_data for k in trusted] == [key.public_data]


def test_a_revoked_certificate_authority_is_not_trusted(tmp_path):
    key = asyncssh.generate_private_key("ssh-ed25519")
    ca = asyncssh.generate_private_key("ssh-ed25519")
    known = tmp_path / "known_hosts"
    known.write_bytes(
        b"dev "
        + key.export_public_key()
        + b"@cert-authority dev "
        + ca.export_public_key()
        + b"@revoked * "
        + ca.export_public_key()
    )
    match = _connect_kwargs(SSHConfig(host="dev", known_hosts=str(known)))[
        "known_hosts"
    ]
    trusted, ca_keys, *_ = match("dev", "", None)
    assert [k.public_data for k in trusted] == [key.public_data]
    assert ca_keys == []
