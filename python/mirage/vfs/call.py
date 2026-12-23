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

from collections.abc import Callable, Collection, Mapping
from typing import Any, TypeVar

from mirage.types import Effect, Target, VfsCall

Fn = TypeVar("Fn", bound=Callable[..., Any])

_MARK = "__vfs_call__"

# Removing or moving a name is what these calls do, and the dispatcher's link,
# overlay and cache bookkeeping for it is keyed on their names.
_NAMED = {
    Effect.REMOVE: ("unlink", "rmdir", "rm_r"),
    Effect.RENAME: ("rename",),
    Effect.COPY: ("copy", "dir_copy"),
}


def vfs_call(
    *,
    effect: Effect,
    target: Target = Target.ANY,
    creates: bool = False,
    subtree: bool = False,
) -> Callable[[Fn], Fn]:
    """Make a VFS method callable by name through the dispatcher.

    ``ws.dispatch("search_abc", path, ...)`` reaches a method marked here
    through every check the dispatcher runs: hidden paths, path rules, the
    mount's mode and admission policies. The effect tells the dispatcher what
    the call does to the mount, so a read-only mount refuses a write and
    a policy judges it as one. A subclass overriding a marked method
    keeps the mark, so a backend writes its ``read`` without repeating it.

    The built-in functions' marks are where the dispatcher's op classes come
    from: which ops follow a link, create a name, run one at a time per
    path or stamp an mtime is read off what they declare here. REMOVE
    belongs to ``unlink``, ``rmdir`` and ``rm_r``, RENAME to ``rename``
    and COPY to ``copy`` and ``dir_copy``: what the dispatcher does
    around them (a link removed rather than followed, a rename refused
    when it would bring hidden entries into view, the links and cache
    below a moved, removed or copied directory) is keyed on those names,
    so another function declaring one is refused. A VFS that deletes,
    moves or copies defines those functions.

    Args:
        effect (Effect): what the call does to the mount.
        target (Target): the kind of entry its path names.
        creates (bool): a WRITE that makes a missing file, as open(2)
            with O_CREAT.
        subtree (bool): the call reaches everything below its paths.
    """

    def mark(fn: Fn) -> Fn:
        names = _NAMED.get(effect, (fn.__name__,))
        if fn.__name__ not in names:
            raise TypeError(
                f"{fn.__name__}: only {', '.join(names)} may declare"
                f" {effect.name}"
            )
        setattr(
            fn, _MARK, VfsCall(fn.__name__, effect, target, creates, subtree)
        )
        return fn

    return mark


def declared(cls: type, name: str) -> VfsCall | None:
    """What ``cls`` declares for ``name``, None when not dispatchable.

    The first class in the method resolution order that marks ``name``
    answers, so an unmarked override inherits its base's mark.

    Args:
        cls (type): the VFS class.
        name (str): the function name.
    """
    for klass in cls.__mro__:
        mark = getattr(klass.__dict__.get(name), _MARK, None)
        if isinstance(mark, VfsCall):
            return mark
    return None


def declared_calls(cls: type) -> dict[str, VfsCall]:
    """Every name ``cls`` marks dispatchable, to what it declares.

    Args:
        cls (type): the VFS class.
    """
    names = sorted({name for klass in cls.__mro__ for name in vars(klass)})
    found = {name: declared(cls, name) for name in names}
    return {name: mark for name, mark in found.items() if mark is not None}


def call_names(
    calls: Mapping[str, VfsCall],
    *,
    effects: Collection[Effect] = tuple(Effect),
    targets: Collection[Target] = tuple(Target),
    creates: bool | None = None,
) -> frozenset[str]:
    """The names in ``calls`` whose declaration matches every filter.

    Args:
        calls (Mapping[str, VfsCall]): names to what they declare.
        effects (Collection[Effect]): the effects to keep.
        targets (Collection[Target]): the targets to keep.
        creates (bool | None): keep only creating (True) or only
            non-creating (False) calls; None keeps both.
    """
    return frozenset(
        name
        for name, mark in calls.items()
        if mark.effect in effects
        and mark.target in targets
        and (creates is None or mark.creates is creates)
    )
