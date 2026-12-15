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

from dataclasses import dataclass

from pydantic import TypeAdapter

from mirage.rs.stream import OpenStream


@dataclass(frozen=True, slots=True)
class SearchHints:
    texts: tuple[str, ...]
    whole_word: bool
    ignore_case: bool


@dataclass(frozen=True, slots=True)
class CompiledHints:
    """A grouped index can use the legacy hints when no stronger query exists."""

    grouped: SearchHints | None
    legacy: SearchHints | None


HINTS = TypeAdapter(CompiledHints)


def compiled_hints(stream: OpenStream) -> CompiledHints:
    """Read the command's candidate hints before its first file begins."""
    return HINTS.validate_json(stream.metadata())


def search_terms(needles: tuple[bytes, ...] | None) -> tuple[str, ...] | None:
    """Keep a literal query from git grep or ast-grep only if every term fits."""
    if needles is None or any(len(n) < 3 for n in needles):
        return None
    return tuple(n.decode("ascii") for n in needles)
