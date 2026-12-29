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

import logging
import socket
import socketserver
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from urllib.parse import urlparse

logger = logging.getLogger(__name__)

CHUNK = 65536


def copy(source: socket.socket, sink: socket.socket) -> None:
    """Hand on what one side sends until it stops, then say so.

    Args:
        source (socket.socket): the side that sends.
        sink (socket.socket): the side it is for.
    """
    try:
        while data := source.recv(CHUNK):
            sink.sendall(data)
    except OSError as exc:
        logger.debug("a relayed connection ended (%s)", exc)
    try:
        sink.shutdown(socket.SHUT_WR)
    except OSError as exc:
        logger.debug("a relayed side had closed (%s)", exc)


@contextmanager
def loopback(url: str) -> Iterator[str]:
    """An address of this machine for a server on another, for as long as
    the context lasts. Mirage sends an MCP server who is calling over https,
    or over http to its own machine alone, and the gateway has only http.
    What goes on to it is not encrypted, so it must be on a private network.

    Args:
        url (str): the server; one over https keeps its address.
    """
    server = urlparse(url)
    if server.scheme == "https":
        yield url
        return
    target = (server.hostname, server.port or 80)

    class Relay(socketserver.BaseRequestHandler):
        """One connection, handed on to ``target``."""

        def handle(self) -> None:
            with socket.create_connection(target) as far:
                back = threading.Thread(
                    target=copy, args=(far, self.request), daemon=True
                )
                back.start()
                copy(self.request, far)
                back.join()

    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), Relay) as relay:
        relay.daemon_threads = True
        threading.Thread(target=relay.serve_forever, daemon=True).start()
        port = relay.server_address[1]
        try:
            yield server._replace(netloc=f"127.0.0.1:{port}").geturl()
        finally:
            relay.shutdown()
