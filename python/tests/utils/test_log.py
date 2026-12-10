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


import io
import logging

import pytest

from mirage.utils.log import configure_logging

TOUCHED = ("mirage", "mirage.workspace", "mirage.vfs")


@pytest.fixture(autouse=True)
def _restore_mirage_logging():
    saved = {
        name: (
            logging.getLogger(name).level,
            list(logging.getLogger(name).handlers),
            logging.getLogger(name).propagate,
        )
        for name in TOUCHED
    }
    yield
    for name, (level, handlers, propagate) in saved.items():
        logger = logging.getLogger(name)
        logger.setLevel(level)
        logger.handlers[:] = handlers
        logger.propagate = propagate


def test_a_handler_takes_mirages_lines_and_the_root_gets_none(caplog):
    stream = io.StringIO()
    configure_logging(level="debug", handler=logging.StreamHandler(stream))
    logging.getLogger("mirage.workspace.executor.redirect").debug(
        "redirect probe found nothing at %s", "/data/missing.txt"
    )
    assert stream.getvalue() == (
        "redirect probe found nothing at /data/missing.txt\n"
    )
    assert not caplog.records


def test_a_host_with_handlers_keeps_them(caplog):
    caplog.set_level(logging.DEBUG)
    configure_logging(level="debug")
    logging.getLogger("mirage.cache").debug("settling after a failed op")
    assert [(r.name, r.levelno) for r in caplog.records] == [
        ("mirage.cache", logging.DEBUG)
    ]
    assert logging.getLogger("mirage").handlers == []


def test_a_level_with_nowhere_to_go_gets_stderr(monkeypatch, capsys):
    monkeypatch.setattr(logging.root, "handlers", [])
    configure_logging(level="info")
    logging.getLogger("mirage.mount.errors").info("policy refused /data/x")
    logging.getLogger("mirage.mount.errors").debug("not shown")
    assert capsys.readouterr().err == "policy refused /data/x\n"


def test_a_dotted_name_sets_the_level_under_it():
    configure_logging(level="error", levels={"mirage.workspace": "debug"})
    assert logging.getLogger("mirage.workspace.lookup").isEnabledFor(
        logging.DEBUG
    )
    assert not logging.getLogger("mirage.vfs.s3").isEnabledFor(logging.WARNING)


def test_nothing_set_leaves_logging_alone():
    configure_logging()
    root = logging.getLogger("mirage")
    assert (root.level, root.handlers, root.propagate) == (
        logging.NOTSET,
        [],
        True,
    )
