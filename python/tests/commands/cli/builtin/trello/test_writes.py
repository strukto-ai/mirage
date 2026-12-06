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

import json

import pytest

from mirage.accessor.trello import TrelloAccessor
from mirage.commands.cli.builtin.trello import TRELLO
from mirage.commands.cli.builtin.trello.card.update import update
from mirage.commands.config import Context
from mirage.commands.spec.types import CommandSpec
from mirage.core.trello.config import TrelloConfig
from mirage.io.types import materialize
from mirage.types import PathSpec
from mirage.workspace.files import Files

# Every card write, with the flags that pass its own validation, so the
# refusal below is the scope's and not a missing-flag ValueError.
CASES = [
    pytest.param(
        "card create", {"list_id": "l1", "name": "card"}, id="create"
    ),
    pytest.param(
        "card comment", {"card_id": "c1", "text": "hi"}, id="comment"
    ),
    pytest.param(
        "card comment-update",
        {"card_id": "c1", "comment_id": "m1", "text": "hi"},
        id="comment-update",
    ),
    pytest.param(
        "card assign", {"card_id": "c1", "member_id": "u1"}, id="assign"
    ),
    pytest.param(
        "card label", {"card_id": "c1", "label_id": "g1"}, id="label"
    ),
    pytest.param(
        "card unlabel", {"card_id": "c1", "label_id": "g1"}, id="unlabel"
    ),
    pytest.param("card move", {"card_id": "c1", "list_id": "l2"}, id="move"),
    pytest.param(
        "card update", {"card_id": "c1", "name": "renamed"}, id="update"
    ),
]


def _spec(path: str) -> CommandSpec:
    node = TRELLO.spec
    for name in path.split():
        node = next(c for c in node.subcommands if c.name == name)
    return node


@pytest.mark.parametrize("path,flags", CASES)
def test_every_card_write_is_classified_as_a_write(
    path: str, flags: dict[str, str]
) -> None:
    """The handler's ``write`` is what policy calls a write and what
    drops the mounts' caches after the leaf runs; an account CLI's write
    consults no mount mode."""
    assert TRELLO.handlers[path].write is True


@pytest.mark.asyncio
@pytest.mark.parametrize("path,flags", CASES)
async def test_a_card_write_refuses_an_id_outside_the_scope(
    trello_account, path: str, flags: dict[str, str]
) -> None:
    """Every card write refuses a card or list on a board the config's
    ``board_ids`` / ``workspace_id`` leave out, before the write.

    The write is addressed by id, so without the check an install
    narrowed to one board writes to any board the token can reach: here
    c1 and l1 sit on Roadmap, outside an install narrowed to Ideas, and
    the fake sees no write.
    """
    fn = TRELLO.handlers[path].fn
    assert fn is not None
    accessor = trello_account.accessor(board_ids=["b3"])
    with pytest.raises(ValueError, match=" is outside the configured scope$"):
        await fn(accessor, [], [], Context(flags=flags, spec=_spec(path)))
    assert await trello_account.writes() == []


async def _write(path: str, accessor, flags, stdin=None):
    fn = TRELLO.handlers[path].fn
    assert fn is not None
    out, _io = await fn(
        accessor, [], [], Context(flags=flags, spec=_spec(path), stdin=stdin)
    )
    return json.loads(await materialize(out))


@pytest.mark.asyncio
async def test_create_move_and_comment_reach_the_board(trello_account):
    accessor = trello_account.accessor()
    card = await _write(
        "card create",
        accessor,
        {"list_id": "l1", "name": "new"},
        stdin=b"piped desc",
    )
    assert (card["card_name"], card["desc"]) == ("new", "piped desc")
    moved = await _write(
        "card move", accessor, {"card_id": card["card_id"], "list_id": "l2"}
    )
    assert moved["list_id"] == "l2"
    comment = await _write(
        "card comment", accessor, {"card_id": card["card_id"], "text": "hi"}
    )
    assert comment["text"] == "hi"


@pytest.mark.asyncio
async def test_assign_label_unlabel_and_comment_update_reach_the_card(
    trello_account,
):
    """Each write answers the card or comment as the service holds it
    after the write, so c2 (no members, no labels) shows each change."""
    accessor = trello_account.accessor()
    assigned = await _write(
        "card assign", accessor, {"card_id": "c2", "member_id": "m2"}
    )
    assert assigned["member_ids"] == ["m2"]
    labelled = await _write(
        "card label", accessor, {"card_id": "c2", "label_id": "lb1"}
    )
    assert labelled["label_ids"] == ["lb1"]
    unlabelled = await _write(
        "card unlabel", accessor, {"card_id": "c2", "label_id": "lb1"}
    )
    assert unlabelled["label_ids"] == []
    edited = await _write(
        "card comment-update",
        accessor,
        {"card_id": "c1", "comment_id": "a2", "text": "edited"},
    )
    assert edited["text"] == "edited"


@pytest.mark.asyncio
async def test_the_install_accessor_reaches_its_account_in_its_scope(
    trello_account,
):
    accessor = TRELLO.accessor(trello_account.config(board_ids=["b1"]))
    card = await _write(
        "card update", accessor, {"card_id": "c1", "name": "renamed"}
    )
    assert card["card_name"] == "renamed"
    with pytest.raises(ValueError, match=" is outside the configured scope$"):
        await _write("card update", accessor, {"card_id": "c5", "name": "x"})


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "value,closed", [("true", True), ("YES", True), ("0", False)]
)
async def test_closed_reads_a_boolean(trello_account, value, closed):
    card = await _write(
        "card update",
        trello_account.accessor(),
        {"card_id": "c1", "closed": value},
    )
    assert card["closed"] is closed


@pytest.mark.asyncio
async def test_closed_refuses_what_is_no_boolean(trello_account):
    with pytest.raises(
        ValueError, match="--closed expects true or false, got 'maybe'"
    ):
        await _write(
            "card update",
            trello_account.accessor(),
            {"card_id": "c1", "closed": "maybe"},
        )


@pytest.mark.asyncio
async def test_empty_stdin_is_no_text(trello_account):
    """An agent's commands read /dev/null: that neither clears a
    description nor posts an empty comment."""
    accessor = trello_account.accessor()
    card = await _write(
        "card create", accessor, {"list_id": "l1", "name": "kept"}, b"desc"
    )
    renamed = await _write(
        "card update",
        accessor,
        {"card_id": card["card_id"], "name": "renamed"},
        stdin=b"",
    )
    assert (renamed["card_name"], renamed["desc"]) == ("renamed", "desc")
    with pytest.raises(ValueError, match="text is required"):
        await _write(
            "card comment", accessor, {"card_id": card["card_id"]}, b""
        )


@pytest.mark.asyncio
async def test_a_required_flag_and_a_missing_text_are_refused(trello_account):
    accessor = trello_account.accessor()
    with pytest.raises(ValueError, match="--list_id is required"):
        await _write("card create", accessor, {"name": "x"})
    with pytest.raises(ValueError):
        await _write("card comment", accessor, {"card_id": "c1"})


@pytest.mark.asyncio
async def test_a_desc_file_is_read_through_the_session_files(trello_account):
    read: list[PathSpec] = []

    async def dispatch(op, path, *args, **kwargs):
        assert op == "read"
        read.append(path)
        return b"from a file", None

    operand = PathSpec.from_str_path("/scratch/desc.txt")
    out, _io = await update(
        trello_account.accessor(),
        [],
        [],
        Context(
            flags={"card_id": "c1", "desc_file": operand},
            spec=_spec("card update"),
            vfs=Files(dispatch),
        ),
    )
    assert json.loads(await materialize(out))["desc"] == "from a file"
    assert (await trello_account.card("c1"))["desc"] == "from a file"
    assert [p.virtual for p in read] == ["/scratch/desc.txt"]


@pytest.mark.asyncio
async def test_a_desc_file_outside_a_workspace_is_refused():
    operand = PathSpec.from_str_path("/scratch/desc.txt")
    with pytest.raises(
        ValueError, match="^--desc_file needs a workspace to read files from$"
    ):
        await update(
            TrelloAccessor(TrelloConfig(api_key="k", api_token="t")),
            [],
            [],
            Context(
                flags={"card_id": "c1", "desc_file": operand},
                spec=_spec("card update"),
            ),
        )
