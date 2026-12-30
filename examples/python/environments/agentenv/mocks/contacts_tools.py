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
import functools
import json
from collections.abc import Awaitable, Callable
from contextlib import AbstractContextManager
from datetime import datetime
from typing import Annotated, Any, NamedTuple

from agentenv_protocol import environment_card, extension
from constants import ACTING_USER
from mocks import contacts_wire as wire
from mocks import roster
from mocks.company import Company
from mocks.contacts_wire import CONTACT, OTHER, PROFILE, ContactsError
from mocks.errors import Refused, UnknownIdentity
from mocks.google import SignedIn
from mocks.mock import Mock
from mocks.tools import tool
from pydantic import BeforeValidator
from sqlalchemy import func, insert, select, update
from sqlalchemy.orm import Session

PAGE = 1000
LISTED = 100
FOUND = 10
MOST_LISTED = 250
MOST_FOUND = 30
MOST_ASKED = 200
GROUPS = 30
MOST_MEMBERS = 1000
GROUP = "contactGroups/"

Row = dict[str, Any]


class Held(NamedTuple):
    """A contact, its name in the mock, and the mark an edit has to give
    back."""

    row: Row
    resource: str
    etag: str


def change(call: Callable[..., Awaitable[Any]]) -> Callable:
    """A tool that reads the caller's contacts to change them, so one waits
    for another.

    Args:
        call (Callable[..., Awaitable[Any]]): the tool.
    """

    @functools.wraps(call)
    async def alone(self: "ContactsTools", *args: Any, **kwargs: Any) -> dict:
        async with self.changing:
            return await call(self, *args, **kwargs)

    return tool()(alone)


class Book(Company):
    """The contacts everyone in the company starts from, in the table the
    benchmark's other servers add a contact to when a share, an invitation
    or a mail reaches someone new."""

    def table(self) -> Any:
        """The table and the version its readers check, as its owner."""
        return self.contacts.ContactsRoster(
            self.engine.sync_engine, owner=True
        )

    async def fill(self, rows: list[Row]) -> None:
        """Replace the contacts.

        Args:
            rows (list[Row]): the contacts, as the benchmark publishes them.
        """
        await self.run(self.lay, rows)

    def lay(self, session: Session, rows: list[Row]) -> None:
        """``fill``'s rows. A server that finds no version leaves the table
        alone, so with no contacts there is none.

        Args:
            session (Session): the transaction.
            rows (list[Row]): the contacts.
        """
        held = self.table()
        tables = held.rows.metadata
        tables.create_all(session.connection())
        for table in tables.sorted_tables:
            session.execute(table.delete())
        if not rows:
            return
        names = held.rows.columns.keys()
        session.execute(
            insert(held.rows), [{k: r.get(k) for k in names} for r in rows]
        )
        session.execute(
            insert(held.contract).values(
                name=self.contacts.CONTRACT_NAME,
                version=self.contacts.CONTRACT_VERSION,
            )
        )

    async def people(self) -> list[Row]:
        """The contacts, those another server added among them."""
        return await self.run(self.read)

    def read(self, session: Session) -> list[Row]:
        """``people``'s rows.

        Args:
            session (Session): the transaction.
        """
        table = self.table().rows
        found = session.execute(select(table).order_by(table.c.contact_id))
        return [dict(row) for row in found.mappings()]

    async def enter(self, address: str, at: datetime) -> None:
        """Make the user a task acts for a contact, if they are none.

        Args:
            address (str): their address.
            at (datetime): when.
        """
        await self.run(self.entered, address, at)

    def entered(self, session: Session, address: str, at: datetime) -> None:
        """``enter``'s row.

        Args:
            session (Session): the transaction.
            address (str): their address.
            at (datetime): when.
        """
        self.note(session, [address], [], at)
        table = self.table().rows
        session.execute(
            update(table)
            .where(func.lower(table.c.email) == address.lower())
            .values(source=CONTACT)
        )


@environment_card(name="contacts")
class ContactsTools(SignedIn):
    """The company's Google Contacts. Its tools answer in the shapes of the
    benchmark's Contacts server, from Mirage's mock of the People API, where
    everyone has contacts of their own: they start alike, with the company's
    people, and each person's changes are theirs alone."""

    name = "contacts"

    def __init__(self, mock: Mock) -> None:
        super().__init__(mock)
        self.company = Book.opened()
        self.bringing = asyncio.Lock()
        self.changing = asyncio.Lock()
        self.forget()

    def forget(self) -> None:
        """Drop what this env keeps beside the mock's rows."""
        # The contacts of the company's each person has been given.
        self.given: dict[str, set[str]] = {}
        # When each group was made, which Google doesn't say.
        self.made: dict[str, str] = {}
        self.signed_in.clear()

    @classmethod
    def running(cls) -> AbstractContextManager[Mock]:
        """The mock, which this env alone reaches."""
        return Mock.spawn("gws", {}, host="127.0.0.1")

    @staticmethod
    def fixture(data: Row) -> Row:
        """The company's contacts, by the columns of their table.

        Args:
            data (Row): the data as the benchmark publishes it.
        """
        rows = [
            {
                **contact,
                **{k: wire.text(contact.get(k)) for k in wire.TEXTS},
                "source": contact.get("source") or CONTACT,
            }
            for contact in data.get("contacts", [])
        ]
        return {"contacts": rows}

    async def load(self, data: Row) -> None:
        """Replace everyone's contacts.

        Args:
            data (Row): the data as the benchmark publishes it.
        """
        rows = self.fixture(data)["contacts"]
        async with self.bringing:
            await self.mock.load({})
            self.forget()
            await roster.record(
                self.name,
                [row["email"] for row in rows if row["is_user"]],
            )
            if self.company is not None:
                await self.company.fill(rows)

    @extension(uri=ACTING_USER, description="Set the user the task acts for.")
    async def set_acting_user(self, user_email: str) -> dict:
        """Make the calls of a caller who is no one in the company as
        ``user_email``, whom everyone new to the env then has as a
        contact.

        Args:
            user_email (str): the user's email.
        """
        if self.company is not None and await self.company.rostered(
            user_email
        ):
            await self.company.enter(user_email, await self.now())
        return await super().set_acting_user(user_email)

    async def api(
        self,
        method: str,
        path: str,
        body: Row | None = None,
        params: Row | None = None,
    ) -> Row:
        """What the People API answers the caller.

        Args:
            method (str): the HTTP method.
            path (str): the path in the API.
            body (Row | None): the JSON body.
            params (Row | None): query parameters.

        Raises:
            ContactsError: the API refused it.
        """
        try:
            answer = await self.request(
                method, f"/v1/{path}", json=body, params=params
            )
        except Refused as exc:
            if exc.status >= 500:
                raise
            error = json.loads(str(exc))["error"]
            raise ContactsError(
                error["status"].lower(), error["message"]
            ) from exc
        return answer.json() if answer.content else {}

    async def every(self, path: str, key: str, **params: Any) -> list[Row]:
        """The whole of a list the API pages.

        Args:
            path (str): the list's path.
            key (str): what its answer calls the rows.
            **params (Any): query parameters.
        """
        found: list[Row] = []
        while True:
            answer = await self.api(
                "GET", path, params={"pageSize": PAGE, **params}
            )
            found += answer.get(key, [])
            if not answer.get("nextPageToken"):
                return found
            params["pageToken"] = answer["nextPageToken"]

    async def book(self) -> dict[str, Held]:
        """The caller's contacts of every kind, by ID.

        Raises:
            UnknownIdentity: they have no account, or are no contact.
        """
        user = self.user().strip()
        if (
            not user
            or self.company is None
            or not await self.company.rostered(user)
        ):
            raise UnknownIdentity(user, self.name)
        people = await self.bring(user)
        held = await self.held(user)
        own = [
            row["contact_id"]
            for row in people
            if row["contact_id"] in held
            and (row["email"] or "").lower() == user.lower()
        ]
        if not own:
            raise UnknownIdentity(user, self.name)
        held[min(own)].row["is_user"] = True
        return held

    async def held(self, user: str) -> dict[str, Held]:
        """The contacts the mock has of someone's, by ID.

        Args:
            user (str): their address.
        """
        found: dict[str, Held] = {}
        mine = await self.every(
            "people/me/connections",
            "connections",
            personFields=",".join(wire.READ),
        )
        others = await self.every(
            "otherContacts",
            "otherContacts",
            readMask=",".join(wire.OTHER_READ),
        )
        for source, people in ((OTHER, others), (CONTACT, mine)):
            for person in people:
                resource = person["resourceName"]
                named = resource.rpartition("/")[2]
                own, _, given = named.partition(".")
                row = wire.contact_row(person, own, source)
                if not given:
                    row["owner_email"] = user
                left = found.get(own)
                if left and left.resource == f"otherContacts/{named}":
                    # A copy cut short left the Other contact it was made of.
                    await self.drop(left)
                found[own] = Held(row, resource, person["etag"])
        return found

    async def bring(self, user: str) -> list[Row]:
        """Give someone the company's contacts they were not given yet, and
        return the company's. One that another server added is no news to
        someone who has the address.

        Args:
            user (str): their address.
        """
        given = self.given.setdefault(user.lower(), set())
        people = await self.company.people()
        if given.issuperset(row["contact_id"] for row in people):
            return people
        async with self.bringing:
            # New data may have come while this call waited.
            given = self.given.setdefault(user.lower(), set())
            people = await self.company.people()
            held = await self.held(user)
            # A call given up on may have added some it didn't note.
            given.update(held)
            new = [row for row in people if row["contact_id"] not in given]
            known = {(one.row["email"] or "").lower() for one in held.values()}
            number = list(self.given).index(user.lower())
            rows = [
                self.copy(row, user, number)
                for row in new
                if row["source"] != OTHER
                or (row["email"] or "").lower() not in known
            ]
            if rows:
                await self.mock.add({"persons": rows})
            given.update(row["contact_id"] for row in new)
        return people

    @staticmethod
    def copy(row: Row, user: str, number: int) -> Row:
        """A contact of the company's as the mock's row of someone's.

        Args:
            row (Row): the contact.
            user (str): whose the copy is.
            number (int): theirs alone, since the mock keeps everyone's
                contacts by one ID.
        """
        stamps = {
            k: wire.seconds(row[k]) if row[k] else None
            for k in ("created_at", "updated_at")
        }
        fields = wire.person_fields({**row, **stamps})
        kind = "otherContacts" if row["source"] == OTHER else "people"
        if row["source"] != OTHER:
            fields["memberships"] = [wire.member(wire.MY_CONTACTS)]
        return {
            "id": f"{kind}/{row['contact_id']}.{number}",
            "source": row["source"],
            "owner": user,
            "fields": fields,
            "updated": stamps["updated_at"] or wire.UNDATED,
        }

    def listed(
        self,
        rows: list[Row],
        limit: int,
        cursor: str | None,
        default: int = LISTED,
        most: int = MOST_LISTED,
    ) -> Row:
        """A page of contacts.

        Args:
            rows (list[Row]): the contacts, in order.
            limit (int): how many the page may hold.
            cursor (str | None): the page.
            default (int): how many when the caller doesn't say.
            most (int): how many any page may hold.
        """
        some, more = wire.page(rows, limit, cursor, default, most)
        return {"contacts": [wire.shown(r, self.local) for r in some], **more}

    async def of(self, source: str) -> list[Row]:
        """The caller's contacts of one kind, by last name.

        Args:
            source (str): the kind.
        """
        book = await self.book()
        rows = [h.row for h in book.values() if h.row["source"] == source]
        return sorted(rows, key=wire.by_last_name)

    async def reread(self, contact_id: str) -> Row:
        """A contact after a change, as the tools answer it.

        Args:
            contact_id (str): its ID.
        """
        held = (await self.book())[contact_id]
        return wire.shown(held.row, self.local)

    @tool()
    async def contacts_get_contacts(
        self,
        limit: int = LISTED,
        cursor: str | None = None,
        sort_order: str | None = None,
    ) -> dict:
        """List your contacts. The people your mails, shares and
        invitations reached are in contacts_list_other_contacts instead.

        Args:
            limit (int): 1-250.
            cursor (str | None): next_cursor of the page before.
            sort_order (str | None): LAST_MODIFIED_ASCENDING, the default,
                LAST_MODIFIED_DESCENDING, FIRST_NAME_ASCENDING or
                LAST_NAME_ASCENDING. One that never changed counts as the
                oldest.
        """
        order = wire.text(sort_order) or wire.SORTS[0]
        if order not in wire.SORTS:
            raise ContactsError(
                "invalid_field",
                f"Invalid sort_order: {sort_order}. One of: "
                f"{', '.join(wire.SORTS)}",
                "sort_order",
            )
        rows = wire.in_order(await self.of(CONTACT), order)
        return self.listed(rows, limit, cursor)

    @tool()
    async def contacts_get_contact(self, contact_id: str) -> dict:
        """Get one contact, with the groups it is in.

        Args:
            contact_id (str): its ID.
        """
        held = (await self.book()).get(contact_id)
        if held is None:
            raise wire.lost(contact_id)
        return wire.shown(held.row, self.local)

    @tool()
    async def contacts_get_current_user_details(self) -> dict:
        """Get your own contact record."""
        held = self.own(await self.book())
        return wire.shown(held.row, self.local)

    @staticmethod
    def own(book: dict[str, Held]) -> Held:
        """The caller's own record: the first of the company's with their
        address.

        Args:
            book (dict[str, Held]): their contacts.
        """
        return next(one for one in book.values() if one.row["is_user"])

    @change
    async def contacts_add_new_contact(
        self,
        first_name: str,
        last_name: str,
        gender: str | None = None,
        age: Annotated[int | None, BeforeValidator(wire.no_bool)] = None,
        nationality: str | None = None,
        city_living: str | None = None,
        country: str | None = None,
        status: str | None = None,
        job: str | None = None,
        description: str | None = None,
        phone: str | None = None,
        email: str | None = None,
        address: str | None = None,
    ) -> dict:
        """Add a contact to your contacts. Two may have the same name.

        Args:
            first_name (str): the first name.
            last_name (str): the last name, "" for none.
            gender (str | None): Male, Female, Other or Unknown.
            age (int | None): 1-100.
            nationality (str | None): the nationality.
            city_living (str | None): the city they live in.
            country (str | None): the country they live in.
            status (str | None): Student, Employed, Unemployed, Retired or
                Unknown.
            job (str | None): the job title.
            description (str | None): notes.
            phone (str | None): the phone number.
            email (str | None): the email address.
            address (str | None): the postal address.
        """
        given = (
            first_name,
            last_name,
            gender,
            status,
            age,
            nationality,
            city_living,
            country,
            job,
            description,
            phone,
            email,
            address,
        )
        row = {
            field: wire.value_of(field, value, field)
            for field, value in zip(wire.EDITABLE, given, strict=True)
        }
        await self.book()
        row["created_at"] = wire.seconds(await self.now())
        made = await self.api(
            "POST", "people:createContact", wire.person_fields(row)
        )
        contact_id = made["resourceName"].rpartition("/")[2]
        return {
            "contact_id": contact_id,
            "message": "Contact created successfully.",
            "contact": await self.reread(contact_id),
        }

    @change
    async def contacts_edit_contact(
        self, contact_id: str, updates: dict
    ) -> dict:
        """Change some fields of a contact of yours. An Other contact has to
        be copied to your contacts first, and groups change with
        contacts_modify_group_members.

        Args:
            contact_id (str): its ID.
            updates (dict): the fields to change, of those of
                contacts_add_new_contact; null or "" clears one, but not a
                name.
        """
        cleaned = wire.edited(updates)
        book = await self.book()
        held = book.get(contact_id)
        if "email" in cleaned and held == self.own(book):
            raise ContactsError(
                "forbidden",
                "Cannot change the authenticated user's own email address.",
            )
        if held is None:
            raise wire.lost(contact_id)
        if held.row["source"] == OTHER:
            raise ContactsError(
                "invalid_field",
                f"{contact_id} is an Other contact and is read-only; copy it "
                "into My Contacts first "
                "(contacts_copy_other_contact_to_my_contacts).",
                "contact_id",
            )
        same = all(held.row[k] == v for k, v in cleaned.items())
        if not same:
            fields = wire.person_fields({**held.row, **cleaned})
            await self.api(
                "PATCH",
                f"{held.resource}:updateContact",
                {**fields, "etag": held.etag},
                {"updatePersonFields": ",".join(wire.WRITTEN)},
            )
        return {
            "contact_id": contact_id,
            "message": "No change: the contact already has these values."
            if same
            else "Contact updated successfully.",
            "contact": await self.reread(contact_id),
        }

    @change
    async def contacts_delete_contact(self, contact_id: str) -> dict:
        """Delete a contact of yours. Your own record can't be deleted.

        Args:
            contact_id (str): its ID.
        """
        book = await self.book()
        held = book.get(contact_id)
        if held is None:
            raise wire.lost(contact_id)
        self.keep_own(book, [held])
        await self.drop(held)
        return {}

    def keep_own(self, book: dict[str, Held], going: list[Held]) -> None:
        """Refuse to delete the caller's own record.

        Args:
            book (dict[str, Held]): their contacts.
            going (list[Held]): the ones to delete.
        """
        if self.own(book) in going:
            raise ContactsError(
                "forbidden",
                "Cannot delete the authenticated user's own contact record.",
            )

    async def drop(self, held: Held) -> None:
        """Take a contact out of the caller's. Google deletes no Other
        contact, so the mock's row goes.

        Args:
            held (Held): the contact.
        """
        if held.row["source"] == OTHER:
            await self.mock.remove("persons", id=held.resource)
        else:
            await self.api("DELETE", f"{held.resource}:deleteContact")

    @tool()
    async def contacts_search_contacts(
        self, query: str, limit: int = FOUND, cursor: str | None = None
    ) -> dict:
        """Search your contacts by the beginnings of words in their names,
        email addresses, phone numbers and jobs. Other contacts are not
        searched.

        Args:
            query (str): the words, all of which a contact has to have; at
                most 40.
            limit (int): 1-30.
            cursor (str | None): next_cursor of the page before.
        """
        wire.words(query)
        found = wire.searched(await self.of(CONTACT), query)
        return self.listed(found, limit, cursor, FOUND, MOST_FOUND)

    @tool()
    async def contacts_list_other_contacts(
        self, limit: int = LISTED, cursor: str | None = None
    ) -> dict:
        """List your Other contacts: the people a mail, a share or an
        invitation reached, who are none of your contacts.

        Args:
            limit (int): 1-250.
            cursor (str | None): next_cursor of the page before.
        """
        return self.listed(await self.of(OTHER), limit, cursor)

    async def directory(self) -> list[Row]:
        """The people of the company's directory, by last name."""
        await self.book()
        people = await self.every(
            "people:listDirectoryPeople",
            "people",
            readMask=",".join(wire.READ),
            sources="DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE",
        )
        rows = [
            wire.contact_row(
                person, person["resourceName"].rpartition("/")[2], PROFILE
            )
            for person in people
        ]
        return sorted(rows, key=wire.by_last_name)

    @tool()
    async def contacts_list_directory_people(
        self, limit: int = LISTED, cursor: str | None = None
    ) -> dict:
        """List the profiles of your organization's directory, if it keeps
        one.

        Args:
            limit (int): 1-250.
            cursor (str | None): next_cursor of the page before.
        """
        return self.listed(await self.directory(), limit, cursor)

    @tool()
    async def contacts_search_directory_people(
        self, query: str, limit: int = LISTED, cursor: str | None = None
    ) -> dict:
        """Search the profiles of your organization's directory, as
        contacts_search_contacts does your contacts.

        Args:
            query (str): the words.
            limit (int): 1-250.
            cursor (str | None): next_cursor of the page before.
        """
        wire.words(query)
        found = wire.searched(await self.directory(), query)
        return self.listed(found, limit, cursor)

    @change
    async def contacts_copy_other_contact_to_my_contacts(
        self, contact_id: str
    ) -> dict:
        """Make an Other contact one of your contacts, where it can be
        edited.

        Args:
            contact_id (str): its ID in contacts_list_other_contacts.
        """
        held = (await self.book()).get(contact_id)
        if held is None:
            raise wire.lost(contact_id)
        if held.row["source"] != OTHER:
            raise ContactsError(
                "invalid_field",
                f"{contact_id} is not an Other contact.",
                "contact_id",
            )
        # Google's own copy has a new ID; the benchmark's keeps it.
        fields = wire.person_fields(held.row)
        fields["memberships"] = [wire.member(wire.MY_CONTACTS)]
        made = {
            "id": f"people/{held.resource.rpartition('/')[2]}",
            "source": CONTACT,
            "owner": self.user().strip(),
            "fields": fields,
            "updated": wire.seconds(await self.now()),
        }
        await self.mock.add({"persons": [made]})
        await self.drop(held)
        return {
            "contact_id": contact_id,
            "message": "Contact copied to My Contacts.",
            "contact": await self.reread(contact_id),
        }

    @tool()
    async def contacts_get_contacts_batch(
        self, contact_ids: list[str]
    ) -> dict:
        """Get several contacts at once, each with its answer or the error
        that it isn't there.

        Args:
            contact_ids (list[str]): their IDs, at most 200.
        """
        if not contact_ids or len(contact_ids) > MOST_ASKED:
            raise ContactsError(
                "invalid_field",
                "Name at least one contact id."
                if not contact_ids
                else f"There is a maximum of {MOST_ASKED} contact ids.",
                "contact_ids",
            )
        book = await self.book()
        responses = []
        for asked in contact_ids:
            held = book.get(asked)
            error = {
                "code": "not_found",
                "message": f"Contact not found: {asked}",
            }
            responses.append(
                {
                    "requested_contact_id": asked,
                    "contact": wire.shown(held.row, self.local)
                    if held
                    else None,
                    "error": None if held else error,
                }
            )
        return {"responses": responses}

    async def groups(self) -> list[Row]:
        """The groups the caller sees: their contacts and the starred ones
        first, then their own by name."""
        user = self.user()
        rows = []
        for group in await self.every("contactGroups", "contactGroups"):
            system = group["groupType"] == "SYSTEM_CONTACT_GROUP"
            named = group["resourceName"].removeprefix(GROUP)
            if system and named not in wire.SYSTEM:
                continue
            updated = group.get("metadata", {}).get("updateTime")
            rows.append(
                {
                    "group_id": named,
                    "name": group["name"],
                    "formatted_name": group["formattedName"],
                    "group_type": group["groupType"],
                    "member_count": group.get("memberCount", 0),
                    "owner_email": None if system else user,
                    "created_at": self.made.get(named, updated),
                    "updated_at": updated,
                }
            )
        system = [
            r for name in wire.SYSTEM for r in rows if r["group_id"] == name
        ]
        own = [r for r in rows if r["owner_email"]]
        return system + sorted(own, key=lambda row: row["name"].lower())

    @staticmethod
    def group_key(given: str) -> str:
        """The ID a group is named by.

        Args:
            given (str): the ID, or the group's name in the API.
        """
        named = given.strip().removeprefix(GROUP).strip()
        if not named:
            raise ContactsError(
                "invalid_field",
                "group_id must name a contact group.",
                "group_id",
            )
        return named

    async def group(self, named: str) -> Row:
        """One group of the caller's.

        Args:
            named (str): its ID.
        """
        for row in await self.groups():
            if row["group_id"] == named:
                return wire.shown(row, self.local)
        raise ContactsError("not_found", f"Contact group not found: {named}")

    @staticmethod
    def check_own(named: str, done: str) -> None:
        """Refuse a change to a system group.

        Args:
            named (str): the group's ID.
            done (str): what was asked, such as ``renamed``.
        """
        if named in wire.SYSTEM:
            raise ContactsError(
                "forbidden", f"System contact groups cannot be {done}."
            )

    @tool()
    async def contacts_list_groups(
        self, limit: int = GROUPS, cursor: str | None = None
    ) -> dict:
        """List your contact groups, each with how many are in it.

        Args:
            limit (int): 1-250.
            cursor (str | None): next_cursor of the page before.
        """
        await self.book()
        rows = await self.groups()
        some, more = wire.page(rows, limit, cursor, GROUPS, MOST_LISTED)
        return {"groups": [wire.shown(r, self.local) for r in some], **more}

    @tool()
    async def contacts_get_group(
        self, group_id: str, max_members: int = 0
    ) -> dict:
        """Get one contact group.

        Args:
            group_id (str): its ID.
            max_members (int): how many of its members' IDs to list, at most
                1000.
        """
        named = self.group_key(group_id)
        book = await self.book()
        row = await self.group(named)
        if max_members > 0:
            members = self.members(book, named)
            rows = wire.in_order(
                (h.row for h in members), "LAST_NAME_ASCENDING"
            )
            ids = [found["contact_id"] for found in rows]
            row["member_contact_ids"] = ids[: min(max_members, MOST_MEMBERS)]
        return row

    @staticmethod
    def members(book: dict[str, Held], named: str) -> list[Held]:
        """The contacts in a group.

        Args:
            book (dict[str, Held]): the caller's contacts.
            named (str): the group's ID.
        """
        return [h for h in book.values() if named in h.row["memberships"]]

    @staticmethod
    def group_name(given: str) -> str:
        """The name a group is to have.

        Args:
            given (str): what the caller asks for.
        """
        asked = given.strip()
        if not asked:
            raise ContactsError(
                "invalid_field", "name must not be blank.", "name"
            )
        return asked

    async def check_free(self, asked: str, named: str | None = None) -> None:
        """Refuse a name another group has.

        Args:
            asked (str): the name.
            named (str | None): the group's ID, None for a new one.
        """
        taken = {
            row["name"].lower()
            for row in await self.groups()
            if row["group_id"] != named
        }
        if asked.lower() in taken | wire.RESERVED:
            raise ContactsError(
                "already_exists",
                f"A contact group named '{asked}' already exists.",
                "name",
            )

    @change
    async def contacts_create_group(self, name: str) -> dict:
        """Create a contact group of yours.

        Args:
            name (str): its name, which none of your groups has yet.
        """
        asked = self.group_name(name)
        await self.book()
        await self.check_free(asked)
        body = {"contactGroup": {"name": asked}}
        made = await self.api("POST", "contactGroups", body)
        named = made["resourceName"].removeprefix(GROUP)
        self.made[named] = made["metadata"]["updateTime"]
        return await self.group(named)

    @change
    async def contacts_update_group(self, group_id: str, name: str) -> dict:
        """Rename a contact group of yours.

        Args:
            group_id (str): its ID.
            name (str): its new name.
        """
        named = self.group_key(group_id)
        self.check_own(named, "renamed")
        asked = self.group_name(name)
        await self.book()
        held = await self.group(named)
        await self.check_free(asked, named)
        if asked != held["name"]:
            etag = (await self.api("GET", GROUP + named))["etag"]
            body = {"contactGroup": {"name": asked, "etag": etag}}
            await self.api("PUT", GROUP + named, body)
        return await self.group(named)

    @change
    async def contacts_delete_group(
        self, group_id: str, delete_contacts: bool = False
    ) -> dict:
        """Delete a contact group of yours.

        Args:
            group_id (str): its ID.
            delete_contacts (bool): delete the contacts in it too.
        """
        named = self.group_key(group_id)
        self.check_own(named, "deleted")
        book = await self.book()
        await self.group(named)
        if delete_contacts:
            self.keep_own(book, self.members(book, named))
        params = {"deleteContacts": str(delete_contacts).lower()}
        await self.api("DELETE", GROUP + named, params=params)
        return {}

    @change
    async def contacts_modify_group_members(
        self,
        group_id: str,
        contact_ids_to_add: list[str] | None = None,
        contact_ids_to_remove: list[str] | None = None,
    ) -> dict:
        """Put contacts of yours in a contact group, and take others out. A
        contact stays in the last group it is in.

        Args:
            group_id (str): the group's ID.
            contact_ids_to_add (list[str] | None): the contacts to put in.
            contact_ids_to_remove (list[str] | None): the ones to take out.
        """
        named = self.group_key(group_id)
        asked = len(contact_ids_to_add or []) + len(
            contact_ids_to_remove or []
        )
        add = list(dict.fromkeys(contact_ids_to_add or []))
        remove = list(dict.fromkeys(contact_ids_to_remove or []))
        both = [one for one in add if one in remove]
        said = None
        if not asked:
            said = "Name at least one contact to add or remove."
        elif asked > MOST_MEMBERS:
            said = (
                "The total number of contact ids must be less than or equal "
                f"to {MOST_MEMBERS}."
            )
        elif both:
            said = f"{both[0]} cannot be both added and removed."
        if said:
            raise ContactsError(
                "invalid_field",
                said,
                "contact_ids_to_add",
                "contact_ids_to_remove",
            )
        book = await self.book()
        await self.group(named)
        for one in add:
            if one in book and book[one].row["source"] == OTHER:
                raise ContactsError(
                    "invalid_field",
                    f"{one} is an Other contact and cannot be added to a "
                    "group; copy it into My Contacts first "
                    "(contacts_copy_other_contact_to_my_contacts).",
                    "contact_ids_to_add",
                )
        inside = {
            held.row["contact_id"]: held.resource
            for held in self.members(book, named)
        }
        going = {inside[one]: one for one in remove if one in inside}
        coming = [
            book[one].resource
            for one in add
            if one in book and one not in inside
        ]
        answer = {}
        if going or coming:
            answer = await self.api(
                "POST",
                f"{GROUP}{named}/members:modify",
                {
                    "resourceNamesToAdd": coming,
                    "resourceNamesToRemove": list(going),
                },
            )
        last = answer.get("canNotRemoveLastContactGroupResourceNames", [])
        return {
            "group_id": named,
            "member_count": (await self.group(named))["member_count"],
            "not_found_contact_ids": [
                one for one in add + remove if one not in book
            ],
            "can_not_remove_last_contact_group_contact_ids": [
                going[resource] for resource in last
            ],
        }
