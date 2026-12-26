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

import aiohttp
import pytest

from mirage import Workspace
from mirage.commands.cli.builtin.hubspot import HUBSPOT, writes
from mirage.commands.cli.builtin.hubspot.writes import digest_of
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.io.types import materialize


async def run(account, leaf, *texts, stdin=None, **flags):
    spec = HUBSPOT.spec
    for word in leaf.split():
        spec = next(s for s in spec.subcommands if s.name == word)
    out, io = await HUBSPOT.handlers[leaf].fn(
        account,
        [],
        list(texts),
        Context(flags=flags, spec=spec, stdin=stdin),
    )
    said = await materialize(out) if out is not None else io.stderr
    return said.decode(), io.exit_code


async def made(account, **properties):
    given = [f"{name}={value}" for name, value in properties.items()]
    page, _ = await run(
        account, "objects create", type="notes", property=given
    )
    return json.loads(page)["id"]


@pytest.mark.asyncio
async def test_invalid_arguments_never_reach_the_account(faulted):
    account, fake = faulted
    ws = Workspace({})
    try:
        ws.register_cli("crm", HUBSPOT, account.config)
        await fake.record_requests()
        for line in (
            "objects create --type contacts --property name=Test stray",
            "associations create --from contacts:1 --to deals:2 stray",
            "objects update --type contacts 101 102 --property firstname=Test",
            "objects list --type contacts stray",
            "objects create --type notes --type contacts --property firstname=X",
        ):
            result = await ws.shell(f"crm {line}")
            assert result.exit_code == 2
            assert not await materialize(result.stdout)
            assert b"Usage: crm " in await materialize(result.stderr)
        assert await fake.requests() == []
        result = await ws.shell(
            "crm objects create --type contacts "
            "--property firstname=Pat --property lastname=Jones"
        )
        assert result.exit_code == 0
        props = json.loads(await materialize(result.stdout))["data"][
            "properties"
        ]
        assert (props["firstname"], props["lastname"]) == ("Pat", "Jones")
        assert await fake.requests()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_update_needs_its_preview(account):
    note = await made(account, hs_note_body="a")
    change = {"type": "notes", "property": ["hs_note_body=b"]}
    page, code = await run(account, "objects update", note, **change)
    assert (json.loads(page)["error"]["code"], code) == ("digest_required", 1)
    page, _ = await run(
        account, "objects update", note, dry_run=True, **change
    )
    plan = json.loads(page)
    assert plan["target"]["id"] == note
    sent = {**change, "digest": plan["digest"]}
    page, _ = await run(account, "objects update", note, confirm="1", **sent)
    assert json.loads(page)["error"]["code"] == "confirm_mismatch"
    page, _ = await run(account, "objects update", note, confirm=note, **sent)
    assert json.loads(page)["data"]["properties"]["hs_note_body"] == "b"
    sent["digest"] = "blast-0"
    page, _ = await run(account, "objects update", note, confirm=note, **sent)
    assert json.loads(page)["error"]["code"] == "digest_expired"


def test_the_commands_that_change_records_are_writers():
    writers = [leaf for leaf, held in HUBSPOT.handlers.items() if held.write]
    assert writers == [
        "objects create",
        "objects update",
        "associations create",
    ]


@pytest.mark.asyncio
async def test_an_update_of_one_record_that_changes_nothing_is_refused(
    account,
):
    with pytest.raises(UsageError, match="--property or properties"):
        await run(
            account, "objects update", "101", type="contacts", dry_run=True
        )


@pytest.mark.asyncio
async def test_more_than_a_batch_is_previewed_as_bulk_data(account):
    piped = b'{"properties":{"hs_note_body":"x"}}\n' * 101
    page, _ = await run(
        account, "objects create", stdin=piped, type="notes", dry_run=True
    )
    plan = json.loads(page)
    assert plan["mutation_kind"] == "BulkData"
    assert plan["impact"]["records_affected"] == 101


@pytest.mark.asyncio
async def test_a_digest_lasts_no_longer_than_its_preview_says(
    account, monkeypatch
):
    # Refused for its --confirm, the digest itself still stood.
    clock = {"now": 3000.0}
    monkeypatch.setattr(writes, "system_now", lambda: clock["now"])
    note = await made(account, hs_note_body="a")
    change = {"type": "notes", "property": ["hs_note_body=b"]}
    page, _ = await run(
        account, "objects update", note, dry_run=True, **change
    )
    plan = json.loads(page)
    sent = {**change, "digest": plan["digest"], "confirm": "x"}
    for age, code in ((299, "confirm_mismatch"), (300, "digest_expired")):
        clock["now"] = 3000.0 + age
        page, _ = await run(account, "objects update", note, **sent)
        assert json.loads(page)["error"]["code"] == code
    assert plan["expires_in_seconds"] == 300


BATCH = "/crm/v3/objects/:kind/batch/create"
LINK = "/crm/v4/objects/:kind/:id/associations/default/:to/:toId"
NOTES = b'{"properties":{"hs_note_body":"x"}}\n'


def _created(count: int) -> dict:
    rows = [
        {"id": str(900 + n), "properties": {}, "objectWriteTraceId": str(n)}
        for n in range(count)
    ]
    return {"status": "COMPLETE", "results": rows}


async def _ran(account, leaf, stdin):
    spec = HUBSPOT.spec
    for word in leaf.split():
        spec = next(s for s in spec.subcommands if s.name == word)
    out, io = await HUBSPOT.handlers[leaf].fn(
        account,
        [],
        [],
        Context(flags={"type": "notes"}, spec=spec, stdin=stdin),
    )
    rows = [json.loads(line) for line in (await materialize(out)).splitlines()]
    return rows, io


@pytest.mark.asyncio
async def test_every_record_has_its_row_when_a_later_batch_gets_no_answer(
    faulted,
):
    # The first hundred are written, the connection drops on the second
    # hundred, and the last record is never sent.
    account, fake = faulted
    await fake.answer_next("POST", BATCH, 201, _created(100))
    await fake.answer_next("POST", BATCH, None)
    rows, io = await _ran(account, "objects create", NOTES * 201)
    assert [row["ok"] for row in rows] == [True] * 100 + [False] * 101
    said = [row["error"]["message"] for row in rows[100:]]
    assert all(text.startswith("no answer, so") for text in said[:100])
    assert said[100] == "not sent"
    assert (io.exit_code, bool(io.stderr)) == (1, True)


@pytest.mark.asyncio
async def test_a_write_that_gets_no_answer_at_all_raises(faulted):
    account, fake = faulted
    await fake.answer_next("POST", BATCH, None)
    with pytest.raises(aiohttp.ClientError):
        await _ran(account, "objects create", NOTES)


@pytest.mark.asyncio
async def test_a_dropped_connection_on_the_first_link_raises(faulted):
    account, fake = faulted
    await fake.answer_next("PUT", LINK, None, times=2)
    with pytest.raises(aiohttp.ClientError):
        await run(
            account,
            "associations create",
            **{"from": "contacts:101", "to": "deals:301"},
        )


@pytest.mark.asyncio
async def test_the_links_made_are_shown_when_a_later_one_gets_no_answer(
    faulted,
):
    # aiohttp sends a PUT again when its connection drops, so both drop.
    account, fake = faulted
    second = "/crm/v4/objects/contacts/102/associations/default/deals/302"
    await fake.answer_next("PUT", LINK, None, times=2, path=second)
    piped = (
        b'{"from":"contacts:101","to":"deals:301"}\n'
        b'{"from":"contacts:102","to":"deals:302"}\n'
        b'{"from":"contacts:103","to":"deals:303"}\n'
    )
    rows, io = await _ran(account, "associations create", piped)
    assert [(row["id"], row["ok"]) for row in rows] == [
        ("301", True),
        ("302", False),
        ("303", False),
    ]
    assert rows[1]["error"]["message"].startswith("no answer, so")
    assert rows[2]["error"] == {"status": None, "message": "not sent"}
    assert (io.exit_code, bool(io.stderr)) == (1, True)


@pytest.mark.asyncio
async def test_an_error_that_names_no_record_is_each_unanswered_ones(faulted):
    account, fake = faulted
    refused = {"status": "error", "category": "RATE_LIMITS", "message": "slow"}
    answer = {**_created(1), "errors": [refused], "numErrors": 1}
    await fake.answer_next("POST", BATCH, 207, answer)
    rows, io = await _ran(account, "objects create", NOTES * 2)
    assert [row["ok"] for row in rows] == [True, False]
    assert rows[1]["error"] == {"status": 207, "message": "slow"}
    assert io.exit_code == 1


def test_a_digest_is_for_one_account():
    change = ("objects update --type notes", [{"id": "1"}], 7)
    assert digest_of("1", *change) == digest_of("1", *change)
    assert digest_of("1", *change) != digest_of("2", *change)


@pytest.mark.asyncio
async def test_a_batch_reports_each_record(account):
    note = await made(account, hs_note_body="a")
    piped = f'{{"id":"{note}"}}\n{{"id":"9"}}\n'.encode()
    change = {"type": "notes", "property": ["hs_note_body=c"]}
    page, _ = await run(
        account, "objects update", stdin=piped, dry_run=True, **change
    )
    digest = json.loads(page)["digest"]
    page, code = await run(
        account,
        "objects update",
        stdin=piped,
        digest=digest,
        confirm="2",
        **change,
    )
    written, missing = (json.loads(line) for line in page.splitlines())
    assert (written["ok"], missing["ok"], code) == (True, False, 1)
    assert "Could not get some NOTE objects" in missing["error"]["message"]


@pytest.mark.asyncio
async def test_records_are_created_previewed_and_refused(account):
    piped = b'{"properties":{"hs_note_body":"x"}}\n'
    page, _ = await run(account, "objects create", stdin=piped, type="notes")
    assert json.loads(page)["ok"] is True
    page, _ = await run(
        account, "objects create", type="notes", property=["a=b"], dry_run=True
    )
    assert "digest" not in json.loads(page)
    page, code = await run(
        account, "objects create", type="notes", property=["nope=1"]
    )
    assert (
        'Property \\"nope\\" does not exist'
        in (json.loads(page)["error"]["message"])
    )
    assert code == 1


@pytest.mark.asyncio
async def test_results_keep_the_order_the_records_came_in(account):
    piped = b"".join(
        b'{"properties":{"hs_note_body":"%d"}}\n' % n for n in range(3)
    )
    page, _ = await run(account, "objects create", stdin=piped, type="notes")
    rows = [json.loads(line)["data"] for line in page.splitlines()]
    bodies = [row["properties"]["hs_note_body"] for row in rows]
    assert bodies == ["0", "1", "2"]


@pytest.mark.asyncio
async def test_a_refused_batch_is_reported_for_every_record(account):
    piped = b'{"id":"101"}\n{"id":"102"}\n'
    change = {"type": "contacts", "property": ["nope=1"]}
    page, _ = await run(
        account, "objects update", stdin=piped, dry_run=True, **change
    )
    digest = json.loads(page)["digest"]
    page, code = await run(
        account,
        "objects update",
        stdin=piped,
        digest=digest,
        confirm="2",
        **change,
    )
    rows = [json.loads(line) for line in page.splitlines()]
    assert [row["error"]["status"] for row in rows] == [400, 400]
    assert code == 1


@pytest.mark.asyncio
async def test_links_are_created_one_by_one(account):
    note = await made(account, hs_note_body="a")
    page, _ = await run(
        account,
        "associations create",
        **{"from": f"notes:{note}", "to": "contacts:101"},
    )
    assert json.loads(page)["ok"] is True
    piped = b'{"from":"contacts:101","to":"deals:9"}\n'
    page, code = await run(account, "associations create", stdin=piped)
    assert (json.loads(page)["error"]["status"], code) == (400, 1)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("leaf", "stdin", "flags", "said"),
    [
        ("objects create", None, {}, "--property or records"),
        ("objects create", None, {"property": ["a"]}, "must look like"),
        ("objects create", b"x", {}, "not valid JSON"),
        ("objects create", b"1", {}, "not a JSON object"),
        ("objects update", None, {}, "a record ID or records"),
        ("objects update", b"{}", {}, "needs an id"),
        ("objects update", b'{"id":"1"}', {}, "--property or properties"),
        ("objects update", b'{"id":"1","properties":"ab"}', {}, "JSON object"),
        ("objects create", b'{"properties":[1]}', {}, "JSON object"),
        ("objects create", b'{"properties":null}', {}, "JSON object"),
        (
            "objects update",
            b'{"id":"1","properties":null}',
            {"property": ["a=b"]},
            "JSON object",
        ),
        ("associations create", None, {}, "--from and --to"),
        ("associations create", b'{"from":"contacts:101"}', {}, "needs a to"),
        ("associations create", b'{"to":9,"from":3}', {}, "needs a from"),
    ],
)
async def test_a_line_that_names_nothing_is_refused(
    account, leaf, stdin, flags, said
):
    with pytest.raises(UsageError, match=said):
        await run(account, leaf, stdin=stdin, type="notes", **flags)
