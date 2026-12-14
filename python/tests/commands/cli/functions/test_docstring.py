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

import inspect

import pytest

from mirage.commands.cli.functions.docstring import cleaned, described


@pytest.mark.parametrize(
    "doc",
    [
        "One line.",
        "   Leading space.\n    Then indented.\n      Deeper.\n",
        "\n\n  First after blanks.\n\n  Body.\n\n\n",
        "Tabs.\n\tOne tab.\n\t\tTwo tabs.",
        "Trailing spaces stay.  \n    line   \n      \n",
        "Mixed\n   three\n  two\n    four",
        "Wide 　 space.\n　 next",
        "",
    ],
)
def test_a_docstring_is_cleaned_as_inspect_cleans_it(doc):
    assert cleaned(doc) == inspect.cleandoc(doc)


DOC = """Price a shipment.

A second paragraph.

Usage:
`quote --weight 2`

Args:
    weight: Kilograms.
    service (str): standard or express,
        whichever the sender picked.
    note: Free text.

        Its second paragraph.
Keyword Args:
    express: Rush it.

Returns:
    dict: the price.
    weight: not a parameter here."""


def test_a_docstring_s_description_and_its_parameter_sections_are_read():
    description, notes = described(DOC)
    assert description == (
        "Price a shipment.\n\nA second paragraph.\n\nUsage:\n`quote --weight 2`"
    )
    assert notes == {
        "weight": "Kilograms.",
        "service": "standard or express, whichever the sender picked.",
        "note": "Free text. Its second paragraph.",
        "express": "Rush it.",
    }


@pytest.mark.parametrize(
    "title",
    ["Args", "Arguments", "Parameters", "Params", "Other Parameters", "args"],
)
def test_each_google_title_for_parameters_opens_a_parameter_section(title):
    _, notes = described(f"Do it.\n\n{title}:\n    x: The thing.")
    assert notes == {"x": "The thing."}


def test_a_title_on_the_last_line_is_text():
    description, notes = described("Do it.\n\nArgs:")
    assert description == "Do it.\n\nArgs:"
    assert notes == {}


def test_a_title_with_no_indented_block_under_it_is_text():
    description, notes = described("Do it.\n\nArgs:\nx: not an entry.")
    assert description == "Do it.\n\nArgs:\nx: not an entry."
    assert notes == {}


def test_a_section_s_first_line_sets_its_entries_indentation():
    _, notes = described(
        "Do it.\n\nArgs:\n    x (int): One.\n      y: still x.\n    *rest: Extra."
    )
    assert notes == {"x": "One. y: still x.", "*rest": "Extra."}
