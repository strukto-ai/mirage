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
import re
from base64 import urlsafe_b64encode
from collections.abc import Callable, Iterable
from datetime import datetime
from typing import Any

from mocks.errors import ToolRefusal

CONTACT = "CONTACT"
OTHER = "OTHER_CONTACT"
PROFILE = "DOMAIN_PROFILE"
UNKNOWN = "Unknown"
MY_CONTACTS = "myContacts"
STARRED = "starred"
# The system groups the tools show, of the ones Google has.
SYSTEM = (MY_CONTACTS, STARRED)
RESERVED = {"mycontacts", "my contacts", "starred"}
CHOICES = {
    "gender": ("Male", "Female", "Other", UNKNOWN),
    "status": ("Student", "Employed", "Unemployed", "Retired", UNKNOWN),
}
TEXTS = (
    "nationality",
    "city_living",
    "country",
    "job",
    "description",
    "phone",
    "email",
    "address",
)
EDITABLE = ("first_name", "last_name", "gender", "status", "age", *TEXTS)
AGES = range(1, 101)
# What the mock says a published contact last changed: the data doesn't say.
UNDATED = "1970-01-01T00:00:00.000Z"
# What a contact says that Google has no field for.
CUSTOM = ("age", "nationality", "status", "created_at")
# Everything of a person an edit writes.
WRITTEN = (
    "names",
    "genders",
    "emailAddresses",
    "phoneNumbers",
    "organizations",
    "biographies",
    "addresses",
    "userDefined",
)
READ = (*WRITTEN, "memberships", "metadata")
# An Other contact has no more.
OTHER_READ = ("names", "emailAddresses", "phoneNumbers", "metadata")
SORTS = (
    "LAST_MODIFIED_ASCENDING",
    "LAST_MODIFIED_DESCENDING",
    "FIRST_NAME_ASCENDING",
    "LAST_NAME_ASCENDING",
)
MOST_WORDS = 40
# What ends a word of a searched value. O'Brien is found by brien too.
BREAKS = str.maketrans(dict.fromkeys(".-_+()[],/@", " "))
# What ends a word of a query. An address and an O'Brien are one.
QUERY_BREAK = re.compile(r"(?:[^\w.@%$#^']|'(?!\w)|(?<!\w)')+")

Row = dict[str, Any]


class ContactsError(ToolRefusal):
    """What the Contacts tools refuse a call with, in the envelope of the
    benchmark's Contacts.

    Args:
        code (str): its code.
        said (str): what is wrong.
        *fields (str): the arguments it is about.
    """

    def __init__(self, code: str, said: str, *fields: str) -> None:
        error = {"code": code, "message": said}
        super().__init__(
            json.dumps({"error": error, "invalid_fields": list(fields)})
        )


def lost(contact_id: str) -> ContactsError:
    """The refusal of an ID no contact of the caller's has.

    Args:
        contact_id (str): the ID.
    """
    return ContactsError("not_found", f"Contact not found: {contact_id}")


def text(value: str | None) -> str | None:
    """A text as it is kept: a blank one is none.

    Args:
        value (str | None): the text.
    """
    return value if value and value.strip() else None


def no_bool(value: Any) -> Any:
    """An argument that takes a number, refused if it is a yes or no, which
    would count as 1 or 0.

    Args:
        value (Any): what was given.
    """
    if isinstance(value, bool):
        raise ValueError("must be an integer, not a boolean")
    return value


def chosen(field: str, value: str | None) -> str | None:
    """The choice a gender or status names in any case, None for one there
    isn't.

    Args:
        field (str): ``gender`` or ``status``.
        value (str | None): what was given.
    """
    named = (value or "").strip().lower()
    if not named or (field, named) == ("gender", "unspecified"):
        return UNKNOWN
    return next((c for c in CHOICES[field] if c.lower() == named), None)


def entries(name: str, value: Any) -> Row:
    """A field of a person with one value, nothing for none.

    Args:
        name (str): the field.
        value (Any): its value.
    """
    return {name: [{"value": value}]} if value else {}


def person_fields(row: Row) -> Row:
    """A contact as the fields of a person in Google's People API.

    Args:
        row (Row): the contact.
    """
    given, family = row["first_name"], row["last_name"]
    named = {
        **({"givenName": given} if given else {}),
        **({"familyName": family} if family else {}),
    }
    place = {
        "formattedValue": row.get("address"),
        "city": row.get("city_living"),
        "country": row.get("country"),
    }
    place = {k: v for k, v in place.items() if v}
    gender = row.get("gender") or UNKNOWN
    custom = [
        {"key": key, "value": str(row[key])}
        for key in CUSTOM
        if row.get(key) not in (None, UNKNOWN)
    ]
    job = row.get("job")
    return {
        "names": [named],
        **entries("genders", gender != UNKNOWN and gender.lower()),
        **entries("emailAddresses", row.get("email")),
        **entries("phoneNumbers", row.get("phone")),
        **({"organizations": [{"title": job}]} if job else {}),
        **entries("biographies", row.get("description")),
        **({"addresses": [place]} if place else {}),
        **({"userDefined": custom} if custom else {}),
    }


def member(group: str) -> Row:
    """A person's membership of a group.

    Args:
        group (str): the group's ID.
    """
    named = {
        "contactGroupId": group,
        "contactGroupResourceName": f"contactGroups/{group}",
    }
    return {"contactGroupMembership": named}


def contact_row(person: Row, contact_id: str, source: str) -> Row:
    """A person of Google's People API as the tools answer a contact.

    Args:
        person (Row): the person.
        contact_id (str): the contact's ID.
        source (str): the kind of contact.
    """

    def first(field: str, key: str = "value") -> Any:
        found = person.get(field) or [{}]
        return found[0].get(key)

    custom = {
        entry["key"]: entry["value"] for entry in person.get("userDefined", [])
    }
    age = custom.get("age")
    changed = person["metadata"]["sources"][0]["updateTime"]
    updated = None if changed == UNDATED else changed
    groups = [
        entry["contactGroupMembership"]["contactGroupId"]
        for entry in person.get("memberships", [])
    ]
    return {
        "contact_id": contact_id,
        "first_name": first("names", "givenName") or "",
        "last_name": first("names", "familyName") or "",
        "is_user": False,
        "gender": (first("genders") or UNKNOWN).capitalize(),
        "age": int(age) if age else None,
        "nationality": custom.get("nationality"),
        "city_living": first("addresses", "city"),
        "country": first("addresses", "country"),
        "status": custom.get("status") or UNKNOWN,
        "job": first("organizations", "title"),
        "description": first("biographies"),
        "phone": first("phoneNumbers"),
        "email": first("emailAddresses"),
        "address": first("addresses", "formattedValue"),
        "created_at": custom.get("created_at")
        or (updated if source == OTHER else None),
        "updated_at": updated,
        "source": source,
        "memberships": sorted(groups),
    }


def by_last_name(row: Row) -> tuple[str, str, str]:
    """What orders contacts by last name.

    Args:
        row (Row): the contact.
    """
    names = row["last_name"].lower(), row["first_name"].lower()
    return *names, row["contact_id"]


def in_order(rows: Iterable[Row], order: str) -> list[Row]:
    """Contacts in one of the orders a list has.

    Args:
        rows (Iterable[Row]): the contacts.
        order (str): one of ``SORTS``.
    """
    found = sorted(rows, key=by_last_name)
    if order == "FIRST_NAME_ASCENDING":
        found.sort(key=lambda row: row["first_name"].lower())
    elif order.startswith("LAST_MODIFIED"):
        found.sort(
            key=lambda row: row["updated_at"] or "",
            reverse=order == "LAST_MODIFIED_DESCENDING",
        )
    return found


def words(query: str) -> list[str]:
    """The words of a query.

    Args:
        query (str): the query.
    """
    found = [word for word in QUERY_BREAK.split(query) if word]
    if len(found) > MOST_WORDS:
        raise ContactsError(
            "invalid_field",
            f"query has more than {MOST_WORDS} words.",
            "query",
        )
    return found


def searched(rows: Iterable[Row], query: str) -> list[Row]:
    """The contacts a query finds, by last name: those with a word that
    begins with it, or with a word for each of its words, in their name,
    address, phone number or job.

    Args:
        rows (Iterable[Row]): the contacts.
        query (str): the query.
    """
    asked = words(query)
    if not query.strip():
        return []

    def found(row: Row) -> bool:
        said = " ".join(
            row[key] or ""
            for key in ("first_name", "last_name", "email", "phone", "job")
        )
        spaced = said.translate(BREAKS)
        held = [
            said,
            said.replace("@", " "),
            said.replace("@", " @"),
            spaced,
            spaced.replace("'", " "),
        ]
        hay = " " + " ".join(held).casefold()

        def has(word: str) -> bool:
            return f" {word.casefold()}" in hay

        return has(query) or (bool(asked) and all(map(has, asked)))

    return sorted(filter(found, rows), key=by_last_name)


def page(
    items: list[Row], limit: int, cursor: str | None, default: int, most: int
) -> tuple[list[Row], Row]:
    """One page of a list, and what its answer says of the rest.

    Args:
        items (list[Row]): the whole list.
        limit (int): how many the page may hold, the default below 1.
        cursor (str | None): the page, as the one before it names it.
        default (int): how many when the caller doesn't say.
        most (int): how many any page may hold.
    """
    starts = {token(n): n for n in range(1, len(items) + most + 1)}
    if cursor is not None and cursor not in starts:
        raise ContactsError(
            "invalid_field", "Invalid pagination cursor.", "cursor"
        )
    start = starts[cursor] if cursor is not None else 0
    end = start + min(limit if limit > 0 else default, most)
    more = token(end) if end < len(items) else None
    return items[start:end], {"next_cursor": more, "total": len(items)}


def token(offset: int) -> str:
    """The cursor of the page that starts at ``offset``.

    Args:
        offset (int): how many rows come before it.
    """
    return urlsafe_b64encode(str(offset).encode()).decode().rstrip("=")


def shown(row: Row, local: Callable[[str | None], str | None]) -> Row:
    """A contact or group with its times in the env's time zone.

    Args:
        row (Row): the contact or group.
        local (Callable[[str | None], str | None]): a moment there.
    """
    times = {k: local(row[k]) for k in ("created_at", "updated_at")}
    return {**row, **times}


def edited(updates: Row) -> Row:
    """What an edit's fields leave, checked in the order they are listed.

    Args:
        updates (Row): the fields and their new values.

    Raises:
        ContactsError: one can't be that, or there is none.
    """
    if not updates:
        raise ContactsError(
            "invalid_field",
            "updates must name at least one field to change.",
            "updates",
        )
    unknown = [key for key in updates if key not in EDITABLE]
    if unknown:
        raise ContactsError(
            "invalid_attribute",
            f"Invalid attribute: {', '.join(unknown)}",
            "updates",
        )
    return {k: value_of(k, updates[k]) for k in EDITABLE if k in updates}


def value_of(field: str, value: Any, about: str = "updates") -> Any:
    """The value a new contact or an edit leaves in a field.

    Args:
        field (str): the field.
        value (Any): what was given.
        about (str): the argument it was given in.

    Raises:
        ContactsError: the field can't be that.
    """
    refusal = None
    is_text = isinstance(value, str)
    if field in ("first_name", "last_name"):
        if is_text:
            return value
        refusal = f"{field} must be a string; it cannot be cleared to null."
    elif field in CHOICES:
        if value is not None and not is_text:
            refusal = f"{field} must be a string."
        elif choice := chosen(field, value):
            return choice
        else:
            refusal = f"Invalid {field}: {value}"
    elif field == "age":
        if value is None:
            return None
        if isinstance(value, float) and value.is_integer():
            value = int(value)
        try:
            age = int(str(value).strip())
        except ValueError:
            age = None
        if age in AGES:
            return age
        refusal = (
            "Age must be between 1 and 100"
            if age is not None
            else "age must be an integer between 1 and 100, or null to clear "
            "it."
        )
    elif value is None or is_text:
        return text(value)
    else:
        refusal = f"{field} must be a string, or null to clear it."
    raise ContactsError("invalid_field", refusal, about)


def seconds(at: datetime) -> str:
    """A moment to the second, as the tools say when a contact was made.

    Args:
        at (datetime): the moment.
    """
    return at.replace(microsecond=0).isoformat()
