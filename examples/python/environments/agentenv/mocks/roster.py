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
import os
import re
import string
from collections.abc import Iterable
from urllib.parse import parse_qs, urlsplit, urlunsplit

import asyncpg

logger = logging.getLogger(__name__)

# The table each Google component keeps its accounts in, in its own schema.
ACCOUNTS = "google_accounts"
SPACES = "".join(chr(c) for c in range(0x3001) if chr(c).isspace())
LOWER = str.maketrans(string.ascii_uppercase, string.ascii_lowercase)
SEARCH_PATH = re.compile(r'search_path\s*=\s*"?([^",\s]+)')


def identity_key(address: str) -> str | None:
    """The key an address is rostered under: trimmed, ASCII letters
    lowered, None for a blank one.

    Args:
        address (str): the address.
    """
    return address.strip(SPACES).translate(LOWER) or None


def rows(addresses: Iterable[str]) -> dict[str, str]:
    """One row per account the addresses name, by key, the first
    spelling kept.

    Args:
        addresses (Iterable[str]): the addresses, blanks and repeats
            among them.
    """
    found: dict[str, str] = {}
    for address in addresses:
        if not isinstance(address, str):
            continue
        key = identity_key(address)
        if key is not None:
            found.setdefault(key, address.strip(SPACES))
    return found


def database(url: str) -> tuple[str, str]:
    """The shared database's address and the schema the env gives this
    service, from the ``DATABASE_URL`` agent-env hands every service.

    Args:
        url (str): the URL, its ``options`` setting the search path.
    """
    parts = urlsplit(url)
    options = parse_qs(parts.query).get("options", [""])[0]
    found = SEARCH_PATH.search(options)
    if found is None:
        raise ValueError(
            f"no search_path in the database URL's options: {options!r}"
        )
    return urlunsplit(parts._replace(query="")), found.group(1)


async def record(component: str, addresses: Iterable[str]) -> int:
    """Replace a Google component's accounts on the roster the
    benchmark's Google servers share: Contacts and Gmail refuse a caller
    no component lists. Outside an env, with no shared database, there is
    no roster to keep.

    Args:
        component (str): ``gdrive``, ``gdocs`` or ``gsheets``.
        addresses (Iterable[str]): the addresses its data names.
    """
    url = os.environ.get("DATABASE_URL")
    if not url:
        logger.debug("no DATABASE_URL: %s keeps no roster", component)
        return 0
    dsn, schema = database(url)
    table = f'"{schema.replace(chr(34), chr(34) * 2)}".{ACCOUNTS}'
    found = rows(addresses)
    connection = await asyncpg.connect(dsn)
    try:
        await connection.execute(
            f"CREATE TABLE IF NOT EXISTS {table} (component VARCHAR NOT NULL, "
            "key VARCHAR NOT NULL, email VARCHAR NOT NULL, "
            "PRIMARY KEY (component, key))"
        )
        await connection.execute(
            f"CREATE INDEX IF NOT EXISTS ix_{ACCOUNTS}_key ON {table} (key)"
        )
        async with connection.transaction():
            await connection.execute(
                f"DELETE FROM {table} WHERE component = $1", component
            )
            await connection.executemany(
                f"INSERT INTO {table} (component, key, email) VALUES ($1, $2, $3)",
                [(component, k, e) for k, e in sorted(found.items())],
            )
    finally:
        await connection.close()
    return len(found)
