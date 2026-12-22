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

import importlib
import inspect
import pkgutil
from collections.abc import Callable, Iterator
from typing import Any

import mirage.commands
from mirage.commands.builtin.generic_bind.builders import BUILDERS

# The dispatcher calls every handler with exactly four positional
# arguments (`Mount.run_command`); everything else -- flags, stdin, cwd,
# the namespace facts -- rides the Context bag. A handler that names
# anything else in its signature can never receive it.
HANDLER_PARAMS = ("accessor", "paths", "texts", "ctx")
AGGREGATE_PARAMS = ("results",)


def _handlers() -> Iterator[tuple[str, str, Callable[..., Any]]]:
    """Every registered command handler and generic-bind builder.

    Yields (command name, source label, function) for the handler
    itself and for any aggregate function registered with it.
    """
    seen: set[int] = set()
    for info in pkgutil.walk_packages(
        mirage.commands.__path__, prefix="mirage.commands."
    ):
        module = importlib.import_module(info.name)
        for value in vars(module).values():
            if not callable(value):
                continue
            for rc in getattr(value, "_registered_commands", ()):
                if id(rc) in seen:
                    continue
                seen.add(id(rc))
                source = inspect.getsourcefile(inspect.unwrap(rc.fn)) or "?"
                label = source.split("/mirage/")[-1]
                yield rc.name, label, rc.fn
                if rc.aggregate is not None:
                    yield (
                        rc.name,
                        f"{label} [aggregate]",
                        rc.aggregate,
                    )

    for builder in BUILDERS:
        yield builder.name, builder.fn.__module__, builder.fn


def _param_names(fn: Callable[..., Any]) -> tuple[str, ...] | None:
    try:
        signature = inspect.signature(inspect.unwrap(fn))
    except (TypeError, ValueError):
        return None
    return tuple(signature.parameters)


def test_handlers_take_accessor_paths_texts_opts():
    """Registered handlers have the one dispatcher shape.

    Flags, stdin, cwd, and the namespace facts all ride ``Context``;
    a parameter named after any of them is dead the moment the
    dispatcher stops passing keywords, so the signature itself is
    pinned. A generic builder is an ordinary handler; aggregates take the
    fan-in result list.
    """
    offenders = []
    for name, label, fn in _handlers():
        params = _param_names(fn)
        if params is None:
            continue
        if label.endswith("[aggregate]"):
            expected: tuple[tuple[str, ...], ...] = (AGGREGATE_PARAMS,)
        else:
            expected = (HANDLER_PARAMS,)
        if params not in expected:
            offenders.append(f"{label}: {name}({', '.join(params)})")
    assert not offenders, (
        "handlers are called as fn(accessor, paths, texts, ctx) — flags "
        "and dispatcher facts ride Context, so any other parameter "
        "is never filled:\n" + "\n".join(sorted(set(offenders)))
    )
