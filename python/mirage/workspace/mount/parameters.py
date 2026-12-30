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

import functools
import inspect
from collections.abc import Callable
from typing import Any

from mirage.cache.index.store import IndexCacheStore
from mirage.types import FileStat
from mirage.workspace.mount.constants import HANDED

OpCall = Callable[..., Any]


@functools.cache
def parameters(fn: OpCall) -> tuple[frozenset[str], bool]:
    """The keywords ``fn`` declares and whether it takes arbitrary ones.

    Args:
        fn (OpCall): an unbound function.
    """
    params = inspect.signature(fn).parameters.values()
    names = frozenset(
        p.name
        for p in params
        if p.kind
        in (
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
            inspect.Parameter.KEYWORD_ONLY,
        )
    )
    return names, any(p.kind is inspect.Parameter.VAR_KEYWORD for p in params)


def taken_keywords(
    name: str, fn: OpCall, kwargs: dict[str, Any]
) -> dict[str, Any]:
    """The keywords of ``kwargs`` that ``fn`` takes.

    The mount hands every function its ``index``. A readdir must name
    ``options``, and a subtree read must name ``limit``, to receive them.
    Search overrides also have to name ``index``. Other keywords belong to
    the caller. An unexpected one raises the same TypeError as a direct call.

    Args:
        name (str): the function the caller named, which the error names.
        fn (OpCall): the function about to run.
        kwargs (dict[str, Any]): the call's keywords.
    """
    bound = fn.func if isinstance(fn, functools.partial) else fn
    target = getattr(bound, "__func__", bound)
    names, variadic = parameters(target)
    hint = {
        "readdir": "options",
        "read_tree": "limit",
        "walk_tree": "limit",
    }.get(name, "")
    if variadic:
        handed = {
            k: v for k, v in kwargs.items() if k != hint or hint in names
        }
        if name == "search_files" and "index" not in names:
            return {k: v for k, v in handed.items() if k != "index"}
        return handed
    exempt = {"index", hint} if hint else {"index"}
    unknown = sorted(set(kwargs) - names - exempt)
    if unknown:
        raise TypeError(
            f"{name}() got an unexpected keyword argument {unknown[0]!r}"
        )
    return {k: v for k, v in kwargs.items() if k in names}


def wanted_stats(fn: OpCall) -> frozenset[str]:
    """The stats ``fn`` declares it is handed (``HANDED``).

    Args:
        fn (OpCall): a backend function.
    """
    target = fn.func if isinstance(fn, functools.partial) else fn
    names, variadic = parameters(getattr(target, "__func__", target))
    return frozenset() if variadic else names & HANDED


def takes_index(fn: OpCall) -> bool:
    """Whether a backend function takes the mount's index, to answer a
    fresh check itself.

    Args:
        fn (OpCall): the backend function.
    """
    target = fn.func if isinstance(fn, functools.partial) else fn
    names, variadic = parameters(getattr(target, "__func__", target))
    return variadic or "index" in names


def handed_of(
    fn: OpCall,
    index: IndexCacheStore,
    consume_all: bool = False,
    check_remaining: Callable[[int], None] | None = None,
    /,
    **stats: FileStat | str | None,
) -> dict[str, Any]:
    """The keywords a mount wrapper passes on to the backend function it
    wraps: its index where it takes one, and each stat it declares that
    was found, as it does a ranged read's ``version``.

    Args:
        fn (OpCall): the backend function.
        index (IndexCacheStore): the mount's index.
        consume_all (bool): a streamed reader intends to consume every byte.
        check_remaining (Callable | None): check the bytes left in a copy.
        **stats (FileStat | str | None): the stats the mount resolved,
            and the version a window is pinned to.
    """
    target = fn.func if isinstance(fn, functools.partial) else fn
    names, variadic = parameters(getattr(target, "__func__", target))
    handed: dict[str, Any] = {
        name: stat
        for name, stat in stats.items()
        if stat is not None and (variadic or name in names)
    }
    if variadic or "index" in names:
        handed["index"] = index
    if consume_all and "consume_all" in names:
        handed["consume_all"] = True
    if check_remaining is not None and "check_remaining" in names:
        handed["check_remaining"] = check_remaining
    return handed
