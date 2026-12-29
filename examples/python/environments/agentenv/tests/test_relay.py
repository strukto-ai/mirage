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

import http.server
import socket
import struct
import threading
from urllib.parse import urlparse

import httpx
import pytest
from relay import loopback


class Echo(http.server.BaseHTTPRequestHandler):
    """A server that answers with the role and the body it was sent."""

    protocol_version = "HTTP/1.1"

    def do_POST(self) -> None:
        body = self.rfile.read(int(self.headers["Content-Length"]))
        said = self.headers["AgentEnv-Role"].encode() + b" " + body
        self.send_response(200)
        self.send_header("Content-Length", str(len(said)))
        self.end_headers()
        self.wfile.write(said)

    def log_message(self, *args: str) -> None:
        """Print nothing."""


def test_a_gateway_elsewhere_has_an_address_on_this_machine() -> None:
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Echo) as gateway:
        threading.Thread(target=gateway.serve_forever, daemon=True).start()
        far = f"http://localhost:{gateway.server_port}/mcp"
        body = b"x" * 300_000
        with loopback(far) as near:
            at = urlparse(near)
            with httpx.Client(headers={"AgentEnv-Role": "ana"}) as client:
                answers = [client.post(near, content=body) for _ in range(2)]
        gateway.shutdown()

    assert (at.scheme, at.hostname, at.path) == ("http", "127.0.0.1", "/mcp")
    assert at.port != gateway.server_port
    assert [a.content for a in answers] == [b"ana " + body] * 2


def test_a_relay_ends_with_a_context_that_fails() -> None:
    before = threading.active_count()
    with pytest.raises(RuntimeError), loopback("http://localhost:1/mcp"):
        assert threading.active_count() == before + 1
        raise RuntimeError
    assert threading.active_count() == before


@pytest.mark.parametrize("resets", ["the gateway", "the caller"])
def test_a_side_that_resets_ends_the_other(resets: str) -> None:
    with socket.create_server(("127.0.0.1", 0)) as gateway:
        far = f"http://127.0.0.1:{gateway.getsockname()[1]}/mcp"
        with loopback(far) as near:
            caller = socket.create_connection(
                ("127.0.0.1", urlparse(near).port), timeout=5
            )
            served, _ = gateway.accept()
            served.settimeout(5)
            caller.sendall(b"x")
            assert served.recv(1) == b"x"
            gone, left = (
                (served, caller)
                if resets == "the gateway"
                else (caller, served)
            )
            gone.setsockopt(
                socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0)
            )
            gone.close()
            with left:
                assert left.recv(1) == b""


def test_a_gateway_over_https_keeps_its_address() -> None:
    with loopback("https://gateway.example/mcp") as url:
        assert url == "https://gateway.example/mcp"
