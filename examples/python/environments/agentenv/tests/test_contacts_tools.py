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

import asyncio
import json
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from mcp.server.fastmcp.exceptions import ToolError
from mocks import contacts_wire as wire
from mocks.contacts_tools import Book, ContactsTools
from mocks.contacts_wire import CONTACT, OTHER, ContactsError
from mocks.mock import Mock
from sqlalchemy import (
    Column,
    DateTime,
    Integer,
    MetaData,
    String,
    Table,
    create_engine,
)
from sqlalchemy.orm import Session

PAT, SAM = "pat.lee@x.com", "sam.ray@x.com"


def contact(named: str, first: str, last: str, **more: Any) -> dict:
    """A contact as the company's table has one.

    Args:
        named (str): its ID.
        first (str): the first name.
        last (str): the last name.
        **more (Any): what else it says.
    """
    blank = dict.fromkeys((*wire.TEXTS, "age", "created_at", "updated_at"))
    return {
        **blank,
        "contact_id": named,
        "first_name": first,
        "last_name": last,
        "gender": "Unknown",
        "status": "Unknown",
        "source": CONTACT,
        **more,
    }


STAFF = [
    contact("a1", "Pat", "Lee", email=PAT, job="Manager"),
    contact("a2", "Sam", "Ray", email=SAM, phone="(210) 555-0101"),
    contact("a3", "", "", email="val@pools.com", source=OTHER),
]


class People:
    """The People API over rows of the mock's; it keeps the writes it was
    made. Whose rows a call reads is in its token."""

    def __init__(self) -> None:
        self.rows: list[dict] = []
        self.made = 0
        self.calls: list[tuple[str, str, dict]] = []
        self.crew = self.group("g1", "Crew")
        self.groups = [
            *[
                self.group(n, n.title(), "SYSTEM_CONTACT_GROUP")
                for n in ("friends", "starred", "myContacts")
            ],
            self.group("g0", "zest"),
            self.crew,
        ]

    @staticmethod
    def group(named: str, name: str, kind: str = "USER_CONTACT_GROUP") -> dict:
        """A contact group as the API answers it.

        Args:
            named (str): its ID.
            name (str): its name.
            kind (str): whose it is, Google's or a person's.
        """
        return {
            "resourceName": f"contactGroups/{named}",
            "etag": "g",
            "groupType": kind,
            "name": name,
            "formattedName": name,
            "metadata": {"updateTime": "2026-07-01T14:00:00.000Z"},
        }

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(0)
        path = request.url.path.removeprefix("/v1/")
        if path == "/token":
            return httpx.Response(200, json={"access_token": "t"})
        user = request.headers.get("authorization", "").rpartition(":")[2]
        body = json.loads(request.content) if request.content else {}
        if request.method != "GET":
            self.calls.append((request.method, path, body))
        if path == "/_world/rows":
            held = {row["id"] for row in self.rows}
            if held & {row["id"] for row in body["persons"]}:
                return httpx.Response(400, json={"error": "taken"})
            self.rows += body["persons"]
            return httpx.Response(200, json={})
        if path.startswith("/_world/rows/persons"):
            gone = request.url.params["id"]
            self.rows = [r for r in self.rows if r["id"] != gone]
            return httpx.Response(204)
        if path == "contactGroups":
            if request.method == "POST":
                name = body["contactGroup"]["name"]
                self.groups.append(self.group(f"g{len(self.groups)}n", name))
                return httpx.Response(200, json=self.groups[-1])
            return httpx.Response(200, json={"contactGroups": self.groups})
        if path == "contactGroups/g1/members:modify":
            for row in self.rows:
                if row["id"] in body["resourceNamesToAdd"]:
                    row["fields"]["memberships"].append(wire.member("g1"))
            stay = "canNotRemoveLastContactGroupResourceNames"
            return httpx.Response(
                200, json={stay: body["resourceNamesToRemove"]}
            )
        if path == "contactGroups/g1" and request.method == "DELETE":
            self.calls[-1] = ("DELETE", path, dict(request.url.params))
            return httpx.Response(200, json={})
        if path == "contactGroups/g1":
            if request.method == "PUT":
                given = body["contactGroup"]
                if given.get("etag") != self.crew["etag"]:
                    said = {"status": "INVALID_ARGUMENT", "message": "etag"}
                    return httpx.Response(400, json={"error": said})
                named = given["name"]
                self.crew |= {"name": named, "formattedName": named}
            return httpx.Response(200, json=self.crew)
        if path == "people/me/connections":
            return self.listed("connections", user, CONTACT)
        if path == "otherContacts":
            return self.listed("otherContacts", user, OTHER)
        if path == "people:createContact":
            return self.kept(user, body)
        if path.endswith(":updateContact"):
            assert request.url.params["updatePersonFields"]
            named = path.partition(":")[0]
            [row] = [r for r in self.rows if r["id"] == named]
            if body.pop("etag") != self.person(row)["etag"]:
                said = {"status": "FAILED_PRECONDITION", "message": "etag"}
                return httpx.Response(400, json={"error": said})
            row["edits"] = row.get("edits", 0) + 1
            row["fields"] = body | {
                "memberships": row["fields"]["memberships"]
            }
            row["updated"] = "2026-07-01T14:00:00.000Z"
            return httpx.Response(200, json=self.person(row))
        if path.startswith("people/") and path.endswith(":deleteContact"):
            named = path.partition(":")[0]
            self.rows = [r for r in self.rows if r["id"] != named]
            return httpx.Response(200, json={})
        error = {"code": 404, "status": "NOT_FOUND", "message": path}
        return httpx.Response(404, json={"error": error})

    def kept(self, user: str, fields: dict) -> httpx.Response:
        """Keep a new contact.

        Args:
            user (str): whose it is.
            fields (dict): what it says.
        """
        self.made += 1
        row = {
            "id": f"people/c{self.made}",
            "source": CONTACT,
            "owner": user,
            "fields": {
                **fields,
                "memberships": [wire.member(wire.MY_CONTACTS)],
            },
            "updated": "2026-07-01T14:00:00.000Z",
        }
        self.rows.append(row)
        return httpx.Response(200, json=self.person(row))

    def listed(self, key: str, user: str, source: str) -> httpx.Response:
        """Someone's contacts of one kind.

        Args:
            key (str): what the answer calls them.
            user (str): whose.
            source (str): the kind.
        """
        found = [
            self.person(row)
            for row in self.rows
            if (row["owner"], row["source"]) == (user, source)
        ]
        return httpx.Response(200, json={key: found} if found else {})

    @staticmethod
    def person(row: dict) -> dict:
        """A row as the API answers it.

        Args:
            row (dict): the row.
        """
        source = {"updateTime": row["updated"]}
        return {
            "resourceName": row["id"],
            "etag": f"e{row.get('edits', 0)}",
            "metadata": {"sources": [source]},
            **row["fields"],
        }


class Shared:
    """The company's table, with nothing the benchmark's own modules do."""

    def __init__(self) -> None:
        self.rows = list(STAFF)

    async def rostered(self, address: str) -> bool:
        """Whether an address has an account: everyone at x.com.

        Args:
            address (str): the address.
        """
        return address.lower().endswith("@x.com")

    async def people(self) -> list[dict]:
        """The contacts."""
        return list(self.rows)


def contacts(api: People, user: str = PAT) -> ContactsTools:
    """The env over ``api``.

    Args:
        api (People): the People API.
        user (str): who calls.
    """
    mock = Mock("http://people")
    mock.http = httpx.AsyncClient(
        base_url="http://people", transport=httpx.MockTransport(api)
    )
    env = ContactsTools(mock)
    env.company = Shared()
    env.user = lambda: user
    return env


def said(refused: Any) -> dict:
    """What a refused call answers.

    Args:
        refused (Any): the tool's result.
    """
    assert refused.isError
    return json.loads(refused.content[0].text)


async def test_everyone_starts_with_the_companys_contacts_and_keeps_their_own():
    api = People()
    env = contacts(api)
    await env.contacts_edit_contact("a2", {"job": "Plumber"})
    await env.contacts_add_new_contact("Ben", "Ortiz", email="ben@y.com")
    mine = await env.contacts_get_contacts(sort_order="LAST_NAME_ASCENDING")
    env.user = lambda: SAM
    theirs = await env.contacts_get_contacts(sort_order="LAST_NAME_ASCENDING")
    assert [(r["contact_id"], r["job"]) for r in mine["contacts"]] == [
        ("a1", "Manager"),
        ("c1", None),
        ("a2", "Plumber"),
    ]
    assert [(r["contact_id"], r["job"]) for r in theirs["contacts"]] == [
        ("a1", "Manager"),
        ("a2", None),
    ]


async def test_a_groups_members_are_the_contacts_put_in_it():
    api = People()
    env = contacts(api)
    await env.contacts_modify_group_members("g1", ["a2"])
    api.calls.clear()
    done = await env.contacts_modify_group_members(
        "g1", ["a1", "a2", "zy"], ["zz"]
    )
    assert [body for *_, body in api.calls] == [
        {"resourceNamesToAdd": ["people/a1.0"], "resourceNamesToRemove": []}
    ]
    assert done["not_found_contact_ids"] == ["zy", "zz"]
    listed = await env.contacts_get_group("g1", 1)
    assert listed["member_contact_ids"] == ["a1"]
    kept = await env.contacts_modify_group_members("g1", None, ["a2"])
    assert kept["can_not_remove_last_contact_group_contact_ids"] == ["a2"]
    refused = said(await env.contacts_modify_group_members("g1", ["a3"]))
    assert refused["invalid_fields"] == ["contact_ids_to_add"]


async def test_a_group_is_deleted_with_its_contacts_only_when_asked():
    api = People()
    env = contacts(api)
    await env.contacts_modify_group_members("g1", ["a1"])
    api.calls.clear()
    refused = said(await env.contacts_delete_group("g1", True))
    assert refused["error"]["code"] == "forbidden"
    await env.contacts_delete_group("g1")
    assert api.calls == [
        ("DELETE", "contactGroups/g1", {"deleteContacts": "false"})
    ]


async def test_groups_are_the_two_of_googles_then_ones_own_by_name():
    listed = await contacts(People()).contacts_list_groups()
    assert [g["group_id"] for g in listed["groups"]] == [
        "myContacts",
        "starred",
        "g1",
        "g0",
    ]


@pytest.mark.parametrize("name", ["", "crew", "Starred", "My Contacts"])
async def test_a_group_needs_a_name_no_other_has(name):
    refused = said(await contacts(People()).contacts_create_group(name))
    assert refused["invalid_fields"] == ["name"]


async def test_a_groups_name_can_change_only_its_case():
    renamed = await contacts(People()).contacts_update_group("g1", "CREW")
    assert renamed["name"] == "CREW"


async def test_a_group_is_renamed_with_the_mark_it_was_read_with():
    env = contacts(People())
    renamed = await env.contacts_update_group("g1", "Roofers")
    assert renamed["name"] == "Roofers"
    assert "etag" not in renamed


async def test_a_first_call_given_up_on_does_not_stop_the_next():
    env = contacts(People())
    add = env.mock.add

    async def added(rows: dict) -> None:
        await add(rows)
        raise asyncio.CancelledError

    env.mock.add = added
    with pytest.raises(asyncio.CancelledError):
        await env.contacts_get_contacts()
    env.mock.add = add
    env.company.rows.append(contact("m1", "New", "One"))
    assert (await env.contacts_get_contacts())["total"] == 3


async def test_a_call_that_waits_for_new_data_reads_the_new_data():
    env = contacts(People())
    async with env.bringing:
        call = asyncio.create_task(env.contacts_get_contacts())
        for _ in range(20):
            await asyncio.sleep(0)
        env.forget()
        env.company.rows = [contact("b1", "Pat", "Lee", email=PAT)]
    listed = await call
    assert [r["contact_id"] for r in listed["contacts"]] == ["b1"]


async def test_ones_own_record_is_the_companys_whoever_has_the_address():
    env = contacts(People())
    env.company.rows[0] = contact("z1", "Pat", "Lee", email=PAT)
    await env.contacts_add_new_contact("Pat", "Two", email=PAT)
    await env.contacts_edit_contact("a2", {"email": PAT})
    own = await env.contacts_get_current_user_details()
    assert own["contact_id"] == "z1"
    refused = said(await env.contacts_delete_contact("z1"))
    assert refused["error"]["code"] == "forbidden"
    assert await env.contacts_delete_contact("a2") == {}


async def test_new_data_replaces_what_everyone_had(monkeypatch):
    kept = []

    async def keep(*given: Any) -> None:
        kept.append(given)

    monkeypatch.setattr("mocks.contacts_tools.roster.record", keep)
    env = contacts(People())
    await env.contacts_get_contacts()
    env.mock.load = env.company.fill = keep
    val = {**STAFF[2], "is_user": False, "source": None}
    await env.load({"contacts": [{**STAFF[0], "is_user": True}, val]})
    assert kept[1] == ("contacts", [PAT])
    assert [r["source"] for r in kept[2][0]] == [CONTACT, CONTACT]
    assert env.given == {}


async def test_the_user_a_task_acts_for_becomes_a_contact():
    env = contacts(People())
    met = []

    async def enter(address: str, at: datetime) -> None:
        met.append(address)

    env.company.enter = enter
    await env.set_acting_user("new@x.com")
    await env.set_acting_user("eve@y.com")
    assert met == ["new@x.com"]


async def test_copies_at_once_make_one_contact():
    env = contacts(People())
    await env.contacts_get_contacts()
    copies = await asyncio.gather(
        env.contacts_copy_other_contact_to_my_contacts("a3"),
        env.contacts_copy_other_contact_to_my_contacts("a3"),
    )
    assert said(copies[1])["error"]["code"] == "invalid_field"
    found = await env.contacts_search_contacts("val@pools")
    assert found["total"] == 1


async def test_edits_at_once_are_both_kept():
    env = contacts(People())
    await env.contacts_get_contacts()
    await asyncio.gather(
        env.contacts_edit_contact("a2", {"job": "Plumber"}),
        env.contacts_edit_contact("a2", {"city_living": "Austin"}),
    )
    edited = await env.contacts_get_contact("a2")
    assert (edited["job"], edited["city_living"]) == ("Plumber", "Austin")


async def test_groups_made_at_once_do_not_share_a_name():
    env = contacts(People())
    await env.contacts_get_contacts()
    _, again = await asyncio.gather(
        env.contacts_create_group("Roof"), env.contacts_create_group("roof")
    )
    assert said(again)["error"]["code"] == "already_exists"


async def test_a_copied_other_contact_keeps_when_it_was_made():
    env = contacts(People())
    met = "2026-06-01T09:00:00+00:00"
    at = datetime.fromisoformat(met)
    env.company.rows.append(
        contact(
            "m1",
            "",
            "",
            email="new@y.com",
            source=OTHER,
            created_at=at,
            updated_at=at,
        )
    )
    held = await env.contacts_get_contact("m1")
    copied = await env.contacts_copy_other_contact_to_my_contacts("m1")
    assert copied["contact"]["created_at"] == held["created_at"] is not None


async def test_an_age_is_no_yes_or_no():
    env = contacts(People())
    given = {"first_name": "Ben", "last_name": "Ortiz", "age": True}
    with pytest.raises(ToolError, match="age"):
        await env.create_app().call_tool("contacts_add_new_contact", given)


async def test_only_a_contact_one_made_says_whose_it_is():
    env = contacts(People())
    made = await env.contacts_add_new_contact("Ben", "Ortiz")
    held = await env.contacts_get_contact("a2")
    assert made["contact"]["owner_email"] == PAT
    assert made["contact"]["created_at"]
    assert "owner_email" not in held


async def test_calls_at_once_bring_the_companys_contacts_once():
    api = People()
    env = contacts(api)
    await asyncio.gather(*[env.contacts_get_contacts() for _ in range(4)])
    assert len(api.rows) == len(STAFF)
    env.user = lambda: SAM
    await env.contacts_get_contacts()
    assert len({row["id"] for row in api.rows}) == 2 * len(STAFF)


async def test_someone_another_server_meets_later_is_an_other_contact():
    env = contacts(People())
    await env.contacts_add_new_contact("Ben", "Ortiz", email="Ben@y.com")
    env.company.rows += [
        contact("m1", "", "", email="ben@y.com", source=OTHER),
        contact("m2", "", "", email="new@y.com", source=OTHER),
        contact("m3", "Sam", "Two", email=SAM),
    ]
    assert (await env.contacts_get_contacts())["total"] == 4
    listed = await env.contacts_list_other_contacts()
    assert {r["email"] for r in listed["contacts"]} == {
        "val@pools.com",
        "new@y.com",
    }


async def test_a_contact_one_deleted_does_not_come_back():
    env = contacts(People())
    await env.contacts_delete_contact("a2")
    await env.contacts_delete_contact("a3")
    env.company.rows.append(contact("m1", "New", "One"))
    listed = await env.contacts_get_contacts()
    assert {r["contact_id"] for r in listed["contacts"]} == {"a1", "m1"}
    assert (await env.contacts_list_other_contacts())["contacts"] == []


async def test_a_search_leaves_other_contacts_out():
    found = await contacts(People()).contacts_search_contacts("val")
    assert found["contacts"] == []


async def test_a_copied_other_contact_is_one_of_the_contacts_alone():
    env = contacts(People())
    copied = await env.contacts_copy_other_contact_to_my_contacts("a3")
    assert copied["contact"]["email"] == "val@pools.com"
    assert (await env.contacts_list_other_contacts())["total"] == 0
    found = await env.contacts_search_contacts("val@pools")
    assert [r["contact_id"] for r in found["contacts"]] == ["a3"]
    assert copied["contact_id"] == "a3"


async def test_a_copy_cut_short_is_not_made_twice():
    api = People()
    env = contacts(api)
    await env.contacts_get_contacts()
    drop = env.drop

    async def cut(held: Any) -> None:
        raise asyncio.CancelledError

    env.drop = cut
    with pytest.raises(asyncio.CancelledError):
        await env.contacts_copy_other_contact_to_my_contacts("a3")
    env.drop = drop
    again = await env.contacts_copy_other_contact_to_my_contacts("a3")
    assert said(again)["error"]["code"] == "invalid_field"
    held = [r["id"] for r in api.rows if "/a3." in r["id"]]
    assert held == ["people/a3.0"]
    assert (await env.contacts_search_contacts("val@pools"))["total"] == 1
    await env.contacts_delete_contact("a3")
    assert (await env.contacts_list_other_contacts())["total"] == 0


async def test_only_what_a_copy_left_is_cleared():
    api = People()
    env = contacts(api)
    env.company.rows.append(contact("c1", "Kim", "Oh"))
    await env.contacts_add_new_contact("Ben", "Ortiz")
    await env.contacts_get_contacts()
    assert {"people/c1", "people/c1.0"} <= {r["id"] for r in api.rows}


async def test_one_can_copy_the_other_contact_that_is_oneself():
    env = contacts(People())
    env.company.rows[0] = contact("a1", "", "", email=PAT, source=OTHER)
    copied = await env.contacts_copy_other_contact_to_my_contacts("a1")
    assert copied["contact"]["is_user"]
    assert (await env.contacts_get_contacts())["total"] == 2


async def test_an_edit_that_changes_nothing_is_not_a_change():
    api = People()
    env = contacts(api)
    await env.contacts_get_contacts()
    moved = await env.contacts_edit_contact("a2", {"email": "s@x.com"})
    assert moved["contact"]["email"] == "s@x.com"
    await env.contacts_edit_contact("a2", {"email": SAM})
    changed = moved["contact"]["updated_at"]
    api.calls.clear()
    same = await env.contacts_edit_contact("a2", {"job": " ", "age": None})
    assert same["message"].startswith("No change")
    assert api.calls == []
    assert same["contact"]["updated_at"] == changed


@pytest.mark.parametrize(
    ("call", "code"),
    [
        (lambda e: e.contacts_get_contact("zz"), "not_found"),
        (lambda e: e.contacts_delete_contact("a1"), "forbidden"),
        (
            lambda e: e.contacts_edit_contact("a1", {"email": "z@x.com"}),
            "forbidden",
        ),
        (
            lambda e: e.contacts_edit_contact("a3", {"job": "x"}),
            "invalid_field",
        ),
        (
            lambda e: e.contacts_copy_other_contact_to_my_contacts("a2"),
            "invalid_field",
        ),
        (lambda e: e.contacts_edit_contact("a2", {}), "invalid_field"),
        (
            lambda e: e.contacts_edit_contact("a2", {"nick": "x"}),
            "invalid_attribute",
        ),
        (
            lambda e: e.contacts_add_new_contact("A", "B", gender="x"),
            "invalid_field",
        ),
        (
            lambda e: e.contacts_add_new_contact("A", "B", age=0),
            "invalid_field",
        ),
        (lambda e: e.contacts_get_contacts(cursor="zz"), "invalid_field"),
        (lambda e: e.contacts_get_contacts(sort_order="z"), "invalid_field"),
        (lambda e: e.contacts_get_contacts_batch([]), "invalid_field"),
        (lambda e: e.contacts_delete_group("starred"), "forbidden"),
        (lambda e: e.contacts_update_group("starred", "x"), "forbidden"),
        (
            lambda e: e.contacts_get_contacts_batch(["a2"] * 201),
            "invalid_field",
        ),
        (
            lambda e: e.contacts_modify_group_members("starred"),
            "invalid_field",
        ),
        (
            lambda e: e.contacts_modify_group_members("g", ["a"], ["a"]),
            "invalid_field",
        ),
        (
            lambda e: e.contacts_modify_group_members("g1", ["a2"] * 1001),
            "invalid_field",
        ),
        (lambda e: e.contacts_update_group("zz", " "), "invalid_field"),
    ],
)
async def test_a_call_that_cannot_be_done_says_why(call, code):
    api = People()
    env = contacts(api)
    await env.contacts_get_contacts()
    api.calls.clear()
    assert said(await call(env))["error"]["code"] == code
    assert api.calls == []


@pytest.mark.parametrize(
    "user", ["", "eve@y.com", "new@x.com", "val@pools.com"]
)
async def test_a_caller_who_is_no_contact_is_no_user(user):
    refused = said(await contacts(People(), user).contacts_get_contacts())
    assert refused["reason"] == "unknown_identity"


async def test_a_batch_says_which_contacts_are_not_there():
    env = contacts(People())
    answer = await env.contacts_get_contacts_batch(["a2", "zz"])
    held, lost = answer["responses"]
    assert (held["contact"]["contact_id"], held["error"]) == ("a2", None)
    assert (lost["contact"], lost["error"]["code"]) == (None, "not_found")


def test_a_contact_comes_back_as_it_went():
    row = contact(
        "a1",
        "Ana",
        "O'Neil",
        gender="Female",
        status="Retired",
        age=70,
        nationality="Irish",
        city_living="Austin",
        country="US",
        job="Owner",
        description="Two\nlines",
        phone="1",
        email="a@y.com",
        address="1 Elm",
        created_at="2026-07-01T09:00:00-05:00",
    )
    person = People.person(
        {
            "id": "people/a1",
            "fields": wire.person_fields(row),
            "updated": wire.UNDATED,
        }
    )
    back = wire.contact_row(person, "a1", CONTACT)
    assert {k: back[k] for k in row} == row


ROWS = [
    contact("1", "Ana", "O'Neil", email="ana@clear.example"),
    contact("2", "Ben", "Ortiz-Vega", phone="(210) 555-0187"),
    contact("3", "Cy", "Ames", job="Route Manager"),
]


@pytest.mark.parametrize(
    ("query", "found"),
    [
        ("", []),
        ("  ", []),
        ("o", ["1", "2"]),
        ("neil", ["1"]),
        ("vega ben", ["2"]),
        ("555-0187", ["2"]),
        ("@clear.example", ["1"]),
        ("clear.example", ["1"]),
        ("manager", ["3"]),
        ("anager", []),
        ("ben ames", []),
        ("vega, ben", ["2"]),
        ("cy " * 40, ["3"]),
    ],
)
def test_a_search_is_for_how_words_begin(query, found):
    assert [r["contact_id"] for r in wire.searched(ROWS, query)] == found


def test_a_query_of_too_many_words_is_refused():
    with pytest.raises(ContactsError, match="more than 40"):
        wire.searched(ROWS, "a " * 41)


@pytest.mark.parametrize(
    ("order", "ids"),
    [
        ("LAST_NAME_ASCENDING", "312"),
        ("FIRST_NAME_ASCENDING", "123"),
        ("LAST_MODIFIED_ASCENDING", "123"),
        ("LAST_MODIFIED_DESCENDING", "312"),
    ],
)
def test_a_contact_that_never_changed_counts_as_the_oldest(order, ids):
    rows = [{**row} for row in ROWS]
    rows[2]["updated_at"] = "2026-07-01T09:00:00-05:00"
    found = wire.in_order(rows, order)
    assert "".join(row["contact_id"] for row in found) == ids


def test_pages_follow_each_other_to_the_end():
    first, more = wire.page(ROWS, 2, None, 100, 250)
    rest, end = wire.page(ROWS, 2, more["next_cursor"], 100, 250)
    assert [r["contact_id"] for r in first + rest] == ["1", "2", "3"]
    assert end == {"next_cursor": None, "total": 3}
    assert len(wire.page(ROWS, 0, None, 2, 3)[0]) == 2
    assert len(wire.page(ROWS, 9, None, 2, 2)[0]) == 2


@pytest.mark.parametrize(
    ("field", "value", "kept"),
    [
        ("age", "59", 59),
        ("age", 30.0, 30),
        ("age", None, None),
        ("gender", "FEMALE", "Female"),
        ("gender", None, "Unknown"),
        ("phone", "", None),
        ("first_name", "", ""),
    ],
)
def test_an_edit_keeps_a_value_as_a_new_contact_would(field, value, kept):
    assert wire.edited({field: value}) == {field: kept}


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("age", True),
        ("age", 101),
        ("age", "old"),
        ("first_name", None),
        ("gender", 1),
        ("status", "busy"),
        ("job", 3),
    ],
)
def test_an_edit_refuses_what_a_field_cannot_be(field, value):
    with pytest.raises(ContactsError):
        wire.edited({field: value})


def test_the_companys_table_is_replaced_and_marked_for_its_readers():
    made = MetaData()
    rows = Table(
        "contacts",
        made,
        Column("contact_id", String, primary_key=True),
        Column("email", String),
        Column("source", String),
        Column("created_at", DateTime),
        Column("age", Integer),
    )
    contract = Table(
        "contract", made, Column("name", String), Column("version", Integer)
    )
    engine = create_engine("sqlite://")
    module = SimpleNamespace(
        CONTRACT_NAME="contacts",
        CONTRACT_VERSION=2,
        ContactsRoster=lambda *_, **__: SimpleNamespace(
            rows=rows, contract=contract
        ),
    )
    book = Book(SimpleNamespace(sync_engine=engine), *[None] * 2, module, None)
    with Session(engine) as session:
        book.lay(session, STAFF)
        book.lay(session, STAFF[:2])
        assert [r["contact_id"] for r in book.read(session)] == ["a1", "a2"]
        marks = session.execute(contract.select()).all()
        assert marks == [("contacts", 2)]
        met = []
        book.note = lambda _, who, mails, at: met.extend(who)
        session.execute(rows.update().values(source=OTHER))
        book.entered(session, PAT.upper(), datetime.now(UTC))
        kinds = {r["contact_id"]: r["source"] for r in book.read(session)}
        assert (met, kinds) == ([PAT.upper()], {"a1": CONTACT, "a2": OTHER})
        book.lay(session, [])
        assert session.execute(contract.select()).all() == []
