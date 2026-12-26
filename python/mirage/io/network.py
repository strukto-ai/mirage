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
import errno
import json
import os
import re
import socket
import sys
import threading
from collections import OrderedDict
from collections.abc import Awaitable, Mapping, Sequence
from contextvars import ContextVar
from typing import Any, TypeAlias, TypeVar

from mirage._rs import Stream, StreamError
from mirage.types import JsonValue

T = TypeVar("T")

# A workspace's `network`: True for no limit, False for none at all, or
# the hosts and ranges it may and may not reach and where a connection
# goes instead,
# `{"allowed_domains": [...], "denied_domains": [...], "routes": {...}}`.
NetworkSetting: TypeAlias = (
    bool | Mapping[str, Sequence[str] | Mapping[str, str]]
)

# Each list a `network` mapping takes, and the rule layer it fills.
_LISTS = {"allowed_domains": "allow", "denied_domains": "deny"}

_SHAPE = "{allowed_domains: [...], denied_domains: [...], routes: {...}}"

# A route's end: a bracketed address or a name, and a port.
_ENDPOINT = re.compile(r"(?:\[([^\]]+)\]|([^:\s/\[\]]+)):(\d+)")

# The audit events a connection raises, its address their second argument.
_CONNECTING = frozenset({"socket.connect", "socket.sendto"})


def _endpoint(text: str) -> tuple[str, int]:
    """A route's end, ``host:port`` (an IPv6 address bracketed), as the
    host and the port a connection names them: the host in lower case,
    without its brackets or a trailing dot.

    Args:
        text (str): the end as written.

    Raises:
        ValueError: it is not ``host:port``.
    """
    match = _ENDPOINT.fullmatch(text)
    port = int(match.group(3)) if match is not None else 0
    if match is None or not 0 < port < 65536:
        raise ValueError(f"network: route {json.dumps(text)} is not host:port")
    host = (match.group(1) or match.group(2)).lower()
    return host.removesuffix("."), port


class NetworkRule:
    """Whether a workspace may open one connection: its ``network``
    setting, the process's ceiling and the metadata block, each a layer
    mirage-rs compiles once and every connection must clear, and where a
    connection goes instead. Mirrors the TS ``NetworkRule``.

    Args:
        layers (Sequence[Mapping[str, JsonValue]]): each an ``allow``
            list, a ``deny`` list, or both.
        metadata (bool): refuse the addresses clouds serve a machine its
            credentials at.
        routes (Mapping[str, str] | None): where a connection to
            ``host:port`` goes instead, judged there.

    Raises:
        ValueError: an entry is not an address, a range or a host name,
            or a route is not ``host:port`` or goes to a routed end.
    """

    _RESOLVED_SIZE = 4096

    def __init__(
        self,
        layers: Sequence[Mapping[str, JsonValue]],
        metadata: bool = False,
        routes: Mapping[str, str] | None = None,
    ) -> None:
        config: dict[str, JsonValue] = {
            "layers": [dict(layer) for layer in layers],
            "metadata": metadata,
        }
        try:
            self._stream = Stream("network", json.dumps(config).encode())
        except StreamError as exc:
            raise ValueError(str(exc)) from exc
        # What it was built from, which a narrower rule builds on.
        self.layers = tuple(dict(layer) for layer in layers)
        self.metadata = metadata
        self.routes = dict(routes or {})
        self._targets: dict[tuple[str, int], tuple[str, int]] = {}
        sources: dict[tuple[str, int], str] = {}
        for source, target in self.routes.items():
            end = _endpoint(source)
            if end in sources:
                raise ValueError(
                    f"network: routes {sources[end]} and {source} "
                    "name the same end"
                )
            sources[end] = source
            self._targets[end] = _endpoint(target)
        for source, target in self.routes.items():
            if _endpoint(target) in self._targets:
                raise ValueError(
                    f"network: route {source} goes to {target}, "
                    "which is routed too"
                )
        # The audit hook asks from any thread, and a test runs with the
        # GIL released: one test goes through the stream at a time.
        self._lock = threading.Lock()
        # Each address a lookup this rule let answered, with the port the
        # lookup was for (None when it named none) and the name it was
        # asked for, which a connect, naming only its address, is judged
        # by. Keyed by the port too, so two names sharing an address keep
        # their own ports.
        self._resolved: OrderedDict[tuple[str, int | None], str] = (
            OrderedDict()
        )

    def route(self, host: str, port: int) -> tuple[str, int] | None:
        """Where a connection to ``host`` on ``port`` goes instead: the
        host and the port its route names, None for none.

        Args:
            host (str): the name or the address it connects to.
            port (int): the port it connects to.
        """
        name = host.lower()
        if name.startswith("[") and name.endswith("]"):
            name = name[1:-1]
        return self._targets.get((name.removesuffix("."), port))

    def lets(self, host: str, address: str, port: int | None = None) -> bool:
        """Whether a connection to ``address``, resolved for ``host``, opens.

        Args:
            host (str): the name it was resolved for, empty when unknown.
            address (str): the address it connects to, empty when unknown.
            port (int | None): the port it connects to, None when unknown.
        """
        subject = f"{host}\0{address}\0{'' if port is None else port}"
        with self._lock:
            return self._stream.test(subject.encode())

    def resolved(
        self, host: str, address: str, port: int | None = None
    ) -> bool:
        """Whether a lookup of ``host`` may answer ``address``; one that
        may lets this rule's connects to it at the port it was for, and
        the name it was asked for judges the rest.

        Args:
            host (str): the name looked up.
            address (str): one address it resolved to.
            port (int | None): the port it was looked up for, None when
                unknown.
        """
        if not self.lets(host, address, port):
            return False
        with self._lock:
            self._resolved.pop((address, port), None)
            self._resolved[(address, port)] = host
            while len(self._resolved) > self._RESOLVED_SIZE:
                self._resolved.popitem(last=False)
        return True

    def connects(self, address: str, port: int | None = None) -> bool:
        """Whether a connection to ``address`` opens: one a lookup this
        rule let answered for this port, else one judged by the name a
        lookup that named no port answered it for, else by its address
        alone.

        Args:
            address (str): the address it connects to.
            port (int | None): the port it connects to.
        """
        with self._lock:
            if (address, port) in self._resolved:
                return True
            host = self._resolved.get((address, None), "")
        return self.lets(host, address, port)


def _field(key: str, value: Any) -> bool:
    if key == "routes":
        return isinstance(value, Mapping) and all(
            isinstance(target, str) for target in value.values()
        )
    return (
        key in _LISTS
        and isinstance(value, Sequence)
        and not isinstance(value, str)
        and all(isinstance(entry, str) for entry in value)
    )


def network_layer(setting: NetworkSetting) -> dict[str, JsonValue] | None:
    """The layer a ``network`` setting adds: none for True or routes
    alone, one that lets nothing for False, and its allowed and denied
    lists for a mapping. Mirrors TS's ``networkLayer``.

    Args:
        setting (NetworkSetting): the setting as written.

    Raises:
        ValueError: the setting is none of the three.
    """
    if setting is True:
        return None
    if setting is False:
        return {"allow": []}
    if (
        isinstance(setting, Mapping)
        and setting
        and all(_field(key, value) for key, value in setting.items())
    ):
        layer: dict[str, JsonValue] = {
            _LISTS[key]: list(entries)
            for key, entries in setting.items()
            if key in _LISTS
        }
        return layer or None
    raise ValueError(f"network is true, false or {_SHAPE}, not {setting!r}")


def network_routes(setting: NetworkSetting) -> dict[str, str]:
    """The routes a ``network`` setting names, ``{"host:port":
    "host:port"}``; none for True or False. Mirrors TS's
    ``networkRoutes``.

    Args:
        setting (NetworkSetting): the setting as written.
    """
    if isinstance(setting, bool):
        return {}
    routes = setting.get("routes")
    return dict(routes) if isinstance(routes, Mapping) else {}


def merge_routes(
    base: Mapping[str, str], over: Mapping[str, str]
) -> dict[str, str]:
    """``base``'s routes with ``over``'s in place of any naming the same
    end, as a session's profile routes over its workspace's. Mirrors TS's
    ``mergeRoutes``.

    Args:
        base (Mapping[str, str]): the routes routed over.
        over (Mapping[str, str]): the routes that win.
    """
    named = {_endpoint(source) for source in over}
    kept = {
        source: target
        for source, target in base.items()
        if _endpoint(source) not in named
    }
    return {**kept, **over}


def narrowed(
    base: NetworkRule | None, setting: NetworkSetting
) -> NetworkRule | None:
    """``base`` held also to ``setting``: its layer added and its routes
    over the base's; ``base`` itself when the setting adds neither. A
    rule built here starts watching the process's connections. Mirrors
    TS's ``narrowed``.

    Args:
        base (NetworkRule | None): the rule already in force, None for
            none.
        setting (NetworkSetting): the ``network`` to hold it to as well.
    """
    layer = network_layer(setting)
    routes = network_routes(setting)
    layers = base.layers if base is not None else ()
    held = base.routes if base is not None else {}
    if (layer is None or layer in layers) and all(
        held.get(source) == target for source, target in routes.items()
    ):
        return base
    rule = NetworkRule(
        [*layers, *(() if layer is None else (layer,))],
        base is not None and base.metadata,
        merge_routes(held, routes),
    )
    watch_network()
    return rule


def network_rule(
    setting: NetworkSetting = True, metadata: bool = False
) -> NetworkRule | None:
    """The rule a workspace's connections are judged by: its ``network``,
    with the cloud metadata addresses refused when ``metadata`` is set;
    None when nothing limits or routes it. The first rule built starts watching the
    process's connections. Mirrors TS's ``networkRule``.

    Args:
        setting (NetworkSetting): the workspace's ``network``.
        metadata (bool): refuse the addresses clouds serve a machine its
            credentials at.

    Raises:
        ValueError: the setting or one of its entries is not valid.
    """
    layer = network_layer(setting)
    layers = [] if layer is None else [layer]
    routes = network_routes(setting)
    if not layers and not metadata and not routes:
        return None
    rule = NetworkRule(layers, metadata, routes)
    watch_network()
    return rule


# The rule of the workspace a line or an op runs for, None for no limit.
_rule: ContextVar[NetworkRule | None] = ContextVar(
    "mirage_network_rule", default=None
)


async def run_with_network(rule: NetworkRule | None, call: Awaitable[T]) -> T:
    """``call`` awaited under a workspace's network rule, which every
    connection it opens must clear. Mirrors TS's ``runWithNetwork``.

    Args:
        rule (NetworkRule | None): the workspace's rule, None for none.
        call (Awaitable[T]): the line or the op.
    """
    token = _rule.set(rule)
    try:
        return await call
    finally:
        _rule.reset(token)


def network_lets(host: str, address: str, port: int | None = None) -> bool:
    """Whether the workspace a call runs for may open a connection to
    ``address``, resolved for ``host``. Mirrors TS's ``networkLets``.

    Args:
        host (str): the name it was resolved for, empty when unknown.
        address (str): the address it connects to, empty when unknown.
        port (int | None): the port it connects to, None when unknown.
    """
    rule = _rule.get()
    return rule is None or rule.lets(host, address, port)


def network_route(host: str, port: int) -> tuple[str, int] | None:
    """Where the workspace a call runs for sends a connection to ``host``
    on ``port`` instead, None for nowhere else. Mirrors TS's
    ``networkRoute``.

    Args:
        host (str): the name or the address it connects to.
        port (int): the port it connects to.
    """
    rule = _rule.get()
    return None if rule is None else rule.route(host, port)


def network_bound() -> NetworkRule | None:
    """The rule bound to the running call, None for none, which a
    watcher reads to skip the rest. Mirrors TS's ``networkBound``."""
    return _rule.get()


_watching = False
_watch_lock = threading.Lock()
_connect = socket.socket.connect
_connect_ex = socket.socket.connect_ex
_relays: set[tuple[str, int]] = set()

Found: TypeAlias = list[
    tuple[
        socket.AddressFamily,
        socket.SocketKind,
        int,
        str,
        tuple[str, int] | tuple[str, int, int, int] | tuple[int, bytes],
    ]
]


def _refusal() -> PermissionError:
    return PermissionError(errno.EACCES, os.strerror(errno.EACCES))


def _judged(
    rule: NetworkRule, name: str, port: int | None, found: Found
) -> Found:
    allowed = [
        info for info in found if rule.resolved(name, str(info[4][0]), port)
    ]
    if found and not allowed:
        raise _refusal()
    return allowed


class Lookup:
    """Resolve one destination under the rule captured before the lookup.

    The thread and event loop hooks use the same routing and filtering.
    A later connect can name just an address, so retain a bounded history
    in the caller's context. A routed address can be used once per lookup.

    Args:
        host (bytes | str | None): the requested host.
        port (bytes | str | int | None): the port or service name.
    """

    __slots__ = ("asked", "host", "port", "rule", "wanted")

    _resolve = staticmethod(socket.getaddrinfo)
    _loop_resolve = staticmethod(asyncio.base_events.BaseEventLoop.getaddrinfo)
    _KEPT = 16
    _lookups: ContextVar[
        tuple[tuple[str, int | None, tuple[str, ...]], ...]
    ] = ContextVar("mirage_lookups", default=())
    _hops: ContextVar[
        tuple[tuple[NetworkRule, tuple[str, ...], int, int], ...]
    ] = ContextVar("mirage_hops", default=())

    def __init__(
        self, host: bytes | str | None, port: bytes | str | int | None
    ) -> None:
        self.rule = _rule.get()
        self.host = host
        self.port = port
        text = port.decode() if isinstance(port, bytes) else port
        self.wanted: int | None = (
            int(text)
            if isinstance(text, int) or (text is not None and text.isdigit())
            else None
        )
        self.asked: int | None = None
        if self.rule is not None and host and self.wanted is not None:
            target = self.rule.route(self.name, self.wanted)
            if target is not None:
                self.asked = self.wanted
                self.host, self.port = target
                self.wanted = target[1]

    @property
    def name(self) -> str:
        return (
            self.host.decode()
            if isinstance(self.host, bytes)
            else self.host or ""
        )

    def finish(self, found: Found) -> Found:
        name = self.name
        if not name:
            return found
        if self.rule is not None:
            found = _judged(self.rule, name, self.wanted, found)
        addresses = tuple(dict.fromkeys(str(info[4][0]) for info in found))
        kept = self._lookups.get()[1 - self._KEPT :]
        self._lookups.set((*kept, (name, self.wanted, addresses)))
        if (
            addresses
            and self.rule is not None
            and self.asked is not None
            and self.wanted is not None
        ):
            hops = self._hops.get()[1 - self._KEPT :]
            self._hops.set(
                (*hops, (self.rule, addresses, self.asked, self.wanted))
            )
        return found

    @staticmethod
    def getaddrinfo(
        host: bytes | str | None,
        port: bytes | str | int | None,
        *args: Any,
        **kwargs: Any,
    ) -> Found:
        request = Lookup(host, port)
        return request.finish(
            Lookup._resolve(request.host, request.port, *args, **kwargs)
        )

    @staticmethod
    async def loop_getaddrinfo(
        loop: asyncio.BaseEventLoop,
        host: bytes | str | None,
        port: bytes | str | int | None,
        *args: Any,
        **kwargs: Any,
    ) -> Found:
        request = Lookup(host, port)
        found = await Lookup._loop_resolve(
            loop, request.host, request.port, *args, **kwargs
        )
        return request.finish(found)

    @classmethod
    def named(cls, address: str, port: int) -> str:
        for host, wanted, addresses in reversed(cls._lookups.get()):
            if address in addresses and wanted in (port, None):
                return host
        return ""

    @classmethod
    def answers(cls, host: str, port: int) -> tuple[str, ...]:
        for name, wanted, addresses in reversed(cls._lookups.get()):
            if name == host and wanted in (port, None):
                return addresses
        return ()

    @classmethod
    def _take_route(
        cls, rule: NetworkRule, host: str, port: int
    ) -> int | None:
        hops = cls._hops.get()
        for at in range(len(hops) - 1, -1, -1):
            owner, answered, asked, to = hops[at]
            if owner is rule and host in answered and asked == port:
                left = tuple(other for other in answered if other != host)
                rest = ((owner, left, asked, to),) if left else ()
                cls._hops.set(hops[:at] + rest + hops[at + 1 :])
                return to
        return None

    @classmethod
    def routed(cls, sock: socket.socket, address: Any) -> Any:
        """Where ``sock`` connects instead of ``address``: on to the port a
        route names when a routed lookup of the running call, under the bound
        rule and not yet connected, answered the address for the port asked,
        else where a route of the bound rule
        sends the address and port, its end looked up for the socket's
        family; ``address`` itself when none does.

        Args:
            sock (socket.socket): the connecting socket.
            address (Any): where the program connects it.
        """
        rule = _rule.get()
        if (
            rule is None
            or not isinstance(address, tuple)
            or len(address) < 2
            or not isinstance(address[0], str)
            or not isinstance(address[1], int)
        ):
            return address
        host, port = address[0], address[1]
        if (to := cls._take_route(rule, host, port)) is not None:
            return (host, to, *address[2:])
        target = rule.route(host, port)
        if target is None:
            return address
        found = socket.getaddrinfo(
            target[0], target[1], sock.family, sock.type
        )
        return found[0][4] if found else address


def relay_at(host: str, port: int) -> None:
    """Let connections to a gateway listener through the connect hook,
    which judges each one behind it.

    Args:
        host (str): the listener's address.
        port (int): its port.
    """
    _relays.add((host, port))


def _connecting(event: str, args: tuple[Any, ...]) -> None:
    if event not in _CONNECTING:
        return
    rule = _rule.get()
    if rule is None:
        return
    target = args[1]
    if not isinstance(target, tuple) or not isinstance(target[0], str):
        return
    port = (
        target[1] if len(target) > 1 and isinstance(target[1], int) else None
    )
    if port is not None and (target[0], port) in _relays:
        return
    if not rule.connects(target[0], port):
        raise _refusal()


def _connecting_to(sock: socket.socket, address: Any) -> None:
    _connect(sock, Lookup.routed(sock, address))


def _connecting_to_ex(sock: socket.socket, address: Any) -> int:
    return _connect_ex(sock, Lookup.routed(sock, address))


def watch_network() -> None:
    """Start judging every connection the process opens, once: each
    lookup by the name it was asked for, or the end its route names, on
    a thread or on an event loop, and each connect by its address, sent
    on where a route names first. A hook cannot be removed, and
    one with no rule bound returns at once. Mirrors TS's
    ``watchNetwork``.
    """
    global _watching
    with _watch_lock:
        if _watching:
            return
        _watching = True
        socket.getaddrinfo = Lookup.getaddrinfo
        setattr(
            asyncio.base_events.BaseEventLoop,
            "getaddrinfo",
            Lookup.loop_getaddrinfo,
        )
        sys.addaudithook(_connecting)
        setattr(socket.socket, "connect", _connecting_to)
        setattr(socket.socket, "connect_ex", _connecting_to_ex)
