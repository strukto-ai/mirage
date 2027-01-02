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

import re

from mirage.utils.constants import NAME_MAX_BYTES
from mirage.utils.sanitize import (
    byte_length,
    path_safe_name,
    sanitize_name,
    truncate_bytes,
)

SEPARATOR = "__"


def fit_id_name(label: str, resource_id: str, suffix: str = "") -> str:
    """Join an already-transformed label to its id inside NAME_MAX.

    The id and the suffix are what make the name *address* something, so
    they are spent first and never trimmed; the label takes whatever of the
    255 bytes is left. Trimming the id instead would leave a name that no
    longer resolves.

    Budgets in bytes, not characters: ``sanitize_name`` caps at 100
    characters and ``path_safe_name`` does not cap at all, so a CJK display
    name reached 621 bytes against a 255-byte NAME_MAX and the filesystem
    refused the name outright.

    The caller chooses how to sanitize or escape the display name.

    Args:
        label (str): the display half, already sanitized or path-escaped.
        resource_id (str): the id the name has to keep addressing.
        suffix (str): file extension, counted against the budget.

    Returns:
        str: ``<label>__<resource_id><suffix>``, at most NAME_MAX bytes
        unless the id alone cannot fit.
    """
    budget = NAME_MAX_BYTES - (
        len(SEPARATOR) + byte_length(resource_id) + byte_length(suffix)
    )
    if byte_length(label) > budget:
        label = truncate_bytes(label, budget).rstrip("_")
    return f"{label}{SEPARATOR}{resource_id}{suffix}"


def file_id_name(resource_id: str, *names: str | None) -> str:
    """Name a file blob ``<stem>__<id>.<ext>`` after its first non-empty name.

    An empty name is a missing one, so the next candidate answers for it,
    and a blob with none is ``file``. The extension is what follows the
    last dot only when both sides of that dot hold something and it holds
    no ``/``: ``photo.``, ``.bashrc`` and ``1.2/notes`` keep their whole
    spelling as the stem. The stem goes through ``path_safe_name`` and is
    the only part trimmed to fit NAME_MAX -- the id and extension are what
    make the name resolve, so they are spent first.

    Args:
        resource_id (str): the id the name has to keep addressing.
        *names (str | None): the service's names for the blob, most
            preferred first.

    Returns:
        str: ``<stem>__<resource_id><.ext>``.
    """
    name = next((n for n in names if n), "file")
    stem, _, ext = name.rpartition(".")
    if stem and ext and "/" not in ext:
        return fit_id_name(path_safe_name(stem), resource_id, f".{ext}")
    return fit_id_name(path_safe_name(name), resource_id)


def make_id_name(
    display_name: str,
    resource_id: str,
    *,
    path_safe: bool = False,
    suffix: str = "",
) -> str:
    """Build a name with embedded ID for VFS paths.

    Used by mounts that encode resource IDs in filenames
    for reverse lookups (Discord and Slack).

    By default applies the full ``sanitize_name`` transform: replaces
    unsafe shell chars and spaces with underscores. Set
    ``path_safe=True`` to preserve the original spelling (apostrophes,
    spaces, emoji) and only replace ``/`` with ``∕``. Discord and
    Slack use ``path_safe=True`` so display names stay readable.

    Example::

        make_id_name("general", "C123456")
            → "general__C123456"
        make_id_name("My Project!", "uuid-abc")
            → "My_Project__uuid-abc"
        make_id_name("Zecheng's Server", "G1", path_safe=True)
            → "Zecheng's Server__G1"

    Args:
        display_name (str): human-readable name from the API.
        resource_id (str): VFS-specific unique ID.
        path_safe (bool): if True, preserve spelling and only escape
            the path separator. Otherwise apply full sanitization.
        suffix (str): file extension to append; pass it here rather than
            concatenating it afterwards, so it is counted against the
            NAME_MAX budget instead of pushing the name past it.
    """
    transform = path_safe_name if path_safe else sanitize_name
    return fit_id_name(transform(display_name), resource_id, suffix)


def slug(text: str) -> str:
    """A name in lower-case words joined by dashes: camelCase and
    acronyms split (``listPRsByID`` reads ``list-prs-by-id``), every run
    of other characters one dash, none at either end.

    Args:
        text (str): the name to spell.
    """
    text = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "-", text)
    text = re.sub(r"(?<=[A-Z])(?=[A-Z][a-z]{2})", "-", text)
    return re.sub(r"[^A-Za-z0-9]+", "-", text).strip("-").lower()


class UniqueNames:
    """Names, no two alike."""

    def __init__(self, taken: set[str], joint: str) -> None:
        """Args:
        taken (set[str]): the names in use, to which each one given is
            added.
        joint (str): what goes between a name and its number.
        """
        self._taken = taken
        self._joint = joint
        self._counts: dict[str, int] = {}

    def give(self, name: str, stem: str | None = None) -> str:
        """``name``, or where another has it, ``stem`` and the first number
        that none has.

        Args:
            name (str): the name to give.
            stem (str | None): what a number is added to, ``name`` when
                None.
        """
        stem = name if stem is None else stem
        count = self._counts.get(stem, 1)
        given = name
        while given in self._taken:
            count += 1
            given = f"{stem}{self._joint}{count}"
        self._counts[stem] = count
        self._taken.add(given)
        return given


def command_word(name: str) -> str:
    """The subcommand an MCP tool becomes: its name as :func:`slug`
    spells it, as an OpenAPI operation's (``listObservations`` reads
    ``list-observations``); a name with no such word keeps its spelling,
    underscores read as dashes.

    Args:
        name (str): the tool's name.
    """
    return slug(name) or name.replace("_", "-")
