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

from pathlib import Path

import aiohttp
import pytest
from simworld import (
    Confluence,
    Dataset,
    Jira,
    Salesforce,
    Stripe,
    Teams,
    World,
    process,
)


@pytest.mark.asyncio
async def test_refund_case_across_five_services() -> None:
    fixtures = Dataset(
        Path(__file__).resolve().parents[3] / "integ" / "fixtures"
    )
    case = World(
        jira=Jira(fixtures["jira/v1"]),
        confluence=Confluence(fixtures["confluence/v1"]),
        salesforce=Salesforce(fixtures["salesforce/v1"]),
        teams=Teams(fixtures["teams/v1"]),
        stripe=Stripe(fixtures["stripe/v1"]),
    )
    try:
        async with case:
            jira = case.service("jira")
            docs = case.service("confluence")
            crm = case.service("salesforce")
            teams = case.service("teams")
            stripe = case.service("stripe")

            found = await jira.raw.call(
                "GET",
                "/rest/api/3/search/jql",
                params={"jql": 'project = OPS AND status = "To Do"'},
            )
            assert found["issues"][0]["key"] == "OPS-7"
            pages = await docs.raw.call(
                "GET",
                "/wiki/api/v2/pages",
                params={"title": "Duplicate charge procedure"},
            )
            assert (
                "Refund only the duplicate"
                in pages["results"][0]["body"]["storage"]["value"]
            )
            service = "/services/data/v61.0"
            records = await crm.raw.call(
                "GET",
                service + "/query",
                params={
                    "q": "SELECT Id, Description FROM Case "
                    "WHERE CaseNumber = '00000042'"
                },
            )
            ticket = records["records"][0]
            assert "ch_extra" in ticket["Description"]
            rule = await stripe.response("POST", "/v1/refunds", status=429)
            async with aiohttp.ClientSession() as client:
                url = stripe.url + "/v1/refunds"
                data = {"charge": "ch_extra", "reason": "duplicate"}
                async with client.post(url, data=data) as response:
                    assert response.status == 429
                assert await stripe.state.get("refunds") == []
                assert not await rule.remove()
                async with client.post(url, data=data) as response:
                    assert response.status == 200
                    refund = await response.json()
            assert refund["amount"] == 2500
            original = await stripe.raw.call("GET", "/v1/charges/ch_original")
            assert not original["refunded"]
            await crm.raw.call(
                "PATCH",
                service + "/sobjects/Case/" + ticket["Id"],
                json={"Status": "Closed"},
            )
            issue = "/rest/api/3/issue/OPS-7"
            await jira.raw.call(
                "POST", issue + "/comment", json={"body": refund["id"]}
            )
            await jira.raw.call(
                "POST",
                issue + "/transitions",
                json={"transition": {"id": "31"}},
            )
            thread = (
                "/v1.0/teams/operations/channels/billing/"
                "messages/1767225600000/replies"
            )
            await teams.raw.call(
                "POST", thread, json={"body": {"content": "OPS-7 resolved"}}
            )
            snapshot = await case.snapshot()
            await case.reset()
            assert await stripe.state.get("refunds") == []
            assert (await jira.state.get("issues"))[0]["status"] == "To Do"
            assert (await crm.state.get("cases"))[0]["Status"] == "New"
            assert (await teams.raw.call("GET", thread))["value"] == []
            await case.load(snapshot)
            assert (await stripe.state.get("refunds"))[0]["id"] == refund["id"]
            assert (await jira.state.get("issues"))[0]["status"] == "Done"
            assert (await crm.state.get("cases"))[0]["Status"] == "Closed"
            assert (await teams.raw.call("GET", thread))["value"][0]["body"][
                "content"
            ] == "OPS-7 resolved"
            another = await jira.raw.call(
                "POST",
                "/rest/api/3/issue",
                json={
                    "fields": {
                        "project": {"key": "OPS"},
                        "summary": "Follow up",
                    }
                },
            )
            assert another["key"] == "OPS-8"
            assert another["id"] != "10000"
    finally:
        process.end_all()
