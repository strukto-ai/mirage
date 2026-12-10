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
from collections.abc import Mapping
from typing import Literal

LogLevel = Literal["debug", "info", "warn", "error"]

LEVELS: dict[str, int] = {
    "debug": logging.DEBUG,
    "info": logging.INFO,
    "warn": logging.WARNING,
    "error": logging.ERROR,
}


def configure_logging(
    level: LogLevel | None = None,
    levels: Mapping[str, LogLevel] | None = None,
    handler: logging.Handler | None = None,
) -> None:
    """Set how Mirage logs, with the knobs of TypeScript's ``configureLogging``.

    Mirage logs through ``logging.getLogger(__name__)``, so every logger it
    owns sits under ``mirage``. A host that already set up logging (Lambda's
    runtime, Powertools, ``dictConfig``) needs none of this: Mirage's records
    reach its handlers. A level turned on with no handler anywhere to write
    it gets one on stderr, as TypeScript prints to ``console``. A handler
    given here stops ``mirage`` records reaching the root as well, so no line
    comes out twice.

    Args:
        level (LogLevel | None): the floor for every Mirage logger.
        levels (Mapping[str, LogLevel] | None): the floor for a dotted name
            and every name under it, such as ``mirage.workspace``.
        handler (logging.Handler | None): where Mirage's lines go in place
            of the root's handlers.
    """
    root = logging.getLogger("mirage")
    if level is not None:
        root.setLevel(LEVELS[level])
    for name, value in (levels or {}).items():
        logging.getLogger(name).setLevel(LEVELS[value])
    if (
        handler is None
        and (level is not None or levels)
        and not root.hasHandlers()
    ):
        handler = logging.StreamHandler()
    if handler is not None:
        root.addHandler(handler)
        root.propagate = False
