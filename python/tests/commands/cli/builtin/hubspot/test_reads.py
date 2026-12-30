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

import pytest

from mirage.commands.cli.builtin.hubspot import HUBSPOT
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.core.hubspot.constants import OBJECT_TYPES
from mirage.io.types import materialize

SEARCH = "/crm/v3/objects/:kind/search"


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


@pytest.mark.asyncio
async def test_a_search_combines_its_filters(account):
    page, _ = await run(
        account,
        "objects search",
        type="contacts",
        filter=["lastname~valdez AND phone"],
        properties="phone",
        sort="firstname",
        sort_dir="asc",
        after="0",
    )
    assert '"phone":"(210) 555-0101"' in page
    page, _ = await run(
        account, "objects count", type="contacts", filter=["email=x"]
    )
    assert page == '{"object_type":"contacts","total":0}\n'
    with pytest.raises(UsageError, match="invalid filter"):
        await run(account, "objects search", type="contacts", filter=["a b"])


@pytest.mark.asyncio
async def test_a_search_sorts_by_the_creation_date_its_type_has(faulted):
    account, fake = faulted
    none = {"total": 0, "results": []}
    await fake.answer_next("POST", SEARCH, 200, none, len(OBJECT_TYPES))
    await fake.record_requests()
    for kind in OBJECT_TYPES:
        await run(account, "objects search", type=kind)
    sent = await fake.bodies("POST", SEARCH)
    sorts = [body["sorts"][0]["propertyName"] for body in sent]
    assert dict(zip(OBJECT_TYPES, sorts, strict=True)) == {
        "contacts": "createdate",
        "companies": "createdate",
        "deals": "createdate",
        "tickets": "createdate",
        "products": "createdate",
        "line_items": "createdate",
        "quotes": "hs_createdate",
        "notes": "hs_createdate",
        "meetings": "hs_createdate",
        "calls": "hs_createdate",
        "emails": "hs_createdate",
        "tasks": "hs_createdate",
    }


@pytest.mark.asyncio
async def test_records_are_read_by_id(account):
    piped = b'{"id":"101"}\n102\n'
    page, code = await run(
        account, "objects get", stdin=piped, type="contacts"
    )
    assert (page.count("\n"), code) == (2, 0)
    page, code = await run(account, "objects get", "101", "9", type="contacts")
    assert (page.count("\n"), code) == (1, 1)
    with pytest.raises(UsageError, match="record ID is required"):
        await run(account, "objects get", type="contacts")
    with pytest.raises(UsageError, match="has no id"):
        await run(account, "objects get", stdin=b"{}", type="contacts")


@pytest.mark.asyncio
async def test_the_account_describes_itself(account):
    page, _ = await run(account, "objects types")
    assert page.startswith('{"name":"contacts"')
    page, _ = await run(
        account, "objects list", type="deals", limit=1, after="302"
    )
    assert '"id":"302"' in page
    page, _ = await run(account, "properties list", type="deals")
    assert '"name":"dealname"' in page
    page, _ = await run(account, "properties get", "email", type="contacts")
    assert '"name":"email"' in page
    page, _ = await run(
        account, "properties options-list", "lifecyclestage", type="contacts"
    )
    assert page.startswith('{"value":"subscriber"')
    page, _ = await run(account, "pipelines list", type="deals")
    assert '"label":"Leasing"' in page
    page, _ = await run(account, "pipelines get", "default", type="deals")
    assert '"label":"Leasing"' in page
    page, _ = await run(
        account, "pipelines stages", type="deals", pipeline="default"
    )
    assert '"label":"Signed"' in page
    page, _ = await run(account, "owners list")
    assert '"email":"dana@example.com"' in page
    with pytest.raises(UsageError, match="expected one property name"):
        await run(account, "properties get", type="contacts")


@pytest.mark.asyncio
async def test_links_and_activities_of_a_record(account):
    page, _ = await run(
        account, "associations list", **{"from": "contacts:102", "to": "deals"}
    )
    assert page.startswith('{"id":"302","labels":[]')
    with pytest.raises(UsageError, match="--from must look like"):
        await run(
            account, "associations list", **{"from": "102", "to": "deals"}
        )
    page, _ = await run(account, "activities list", contact="101")
    assert page.index('"type":"CALL"') < page.index('"id":"501"')
    with pytest.raises(UsageError, match="pass one of --contact"):
        await run(account, "activities list", contact="101", deal="301")
