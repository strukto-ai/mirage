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

import pytest

from mirage.commands.cli.operand import (
    ensure_dir,
    first_text,
    flag_object,
    json_object,
    read_operand,
)
from mirage.commands.cli.types import FlagInput
from mirage.commands.spec.flag_view import FlagBag, FlagView
from mirage.commands.spec.types import FlagValue
from mirage.types import FileStat, FileType, JsonValue, PathSpec
from mirage.workspace.files import Files


def _path(value: str) -> PathSpec:
    return PathSpec.from_str_path(value)


class _Files:
    def __init__(self, known: set[str]) -> None:
        self.known = known
        self.created: list[str] = []

    async def read(self, path: PathSpec) -> bytes:
        if path.virtual == "/f/x":
            raise NotADirectoryError(path.virtual)
        if path.virtual == "/locked":
            raise PermissionError(path.virtual)
        if path.virtual not in self.known:
            raise FileNotFoundError(path.virtual)
        return b"data"

    async def stat(self, path: PathSpec) -> None:
        if path.virtual == "/locked":
            raise PermissionError(path.virtual)
        if path.virtual not in self.known:
            raise FileNotFoundError(path.virtual)

    async def mkdir(self, path: PathSpec) -> None:
        if path.virtual == "/a/race":
            raise FileExistsError(path.virtual)
        if path.virtual == "/a/denied":
            raise PermissionError(path.virtual)
        self.created.append(path.virtual)


def test_first_text_refuses_nothing():
    assert first_text(["x"], "id") == "x"
    with pytest.raises(ValueError, match="id is required"):
        first_text([""], "id")


@pytest.mark.asyncio
async def test_read_operand_needs_a_workspace():
    with pytest.raises(ValueError, match="--file needs a workspace"):
        await read_operand(None, _path("/a"), "--file")


@pytest.mark.asyncio
async def test_read_operand_names_a_missing_file():
    files = _Files({"/a"})
    assert await read_operand(files, _path("/a"), "--file") == b"data"
    with pytest.raises(ValueError, match="read /b: No such file"):
        await read_operand(files, _path("/b"), "--file")
    with pytest.raises(ValueError, match="^attach /f/x: Not a directory$"):
        await read_operand(files, _path("/f/x"), "--file", "attach")


@pytest.mark.asyncio
async def test_read_operand_lets_any_other_failure_through():
    with pytest.raises(PermissionError):
        await read_operand(_Files(set()), _path("/locked"), "--file")


@pytest.mark.asyncio
async def test_ensure_dir_creates_parents_first():
    files = _Files({"/a"})
    await ensure_dir(files, _path("/a/b/c"))
    assert files.created == ["/a/b", "/a/b/c"]


@pytest.mark.asyncio
async def test_ensure_dir_tolerates_a_lost_race():
    files = _Files({"/a"})
    await ensure_dir(files, _path("/a/race"))
    assert files.created == []


@pytest.mark.asyncio
async def test_ensure_dir_tolerates_a_parent_another_worker_just_made():
    """A parallel download fans out over files that share parents, so two
    workers can read the same parent as missing and then both create it.
    The loser's EEXIST must not fail the whole gather."""
    dirs: set[str] = set()

    async def dispatch(op, spec, **kwargs):
        path = spec.virtual
        if op == "stat":
            # Yield here, so the second walk probes before the first has
            # created anything. Without it the two run to completion in
            # turn and the race the fix exists for never happens.
            await asyncio.sleep(0)
            if path in dirs:
                return FileStat(name=path, type=FileType.DIRECTORY), None
            raise FileNotFoundError(path)
        if op == "mkdir":
            if path in dirs:
                raise FileExistsError(path)
            dirs.add(path)
            return None, None
        raise AssertionError(f"unexpected op {op}")

    await asyncio.gather(
        ensure_dir(Files(dispatch), _path("/work/out")),
        ensure_dir(Files(dispatch), _path("/work/out")),
    )
    assert dirs == {"/work", "/work/out"}


@pytest.mark.asyncio
async def test_ensure_dir_lets_a_refused_stat_or_mkdir_through():
    files = _Files({"/a"})
    with pytest.raises(PermissionError):
        await ensure_dir(files, _path("/locked/b"))
    with pytest.raises(PermissionError):
        await ensure_dir(files, _path("/a/denied"))
    assert files.created == []


def test_json_object_reads_one_object():
    assert json_object(['{"b": [1, 2], "a": "x"}']) == {"b": [1, 2], "a": "x"}


def test_json_object_reads_a_whole_number_float_as_an_int():
    value = json_object(['{"a": 5.0, "b": 1e2, "c": 1.5}'])
    assert value == {"a": 5, "b": 100, "c": 1.5}
    assert [type(v) for v in value.values()] == [int, int, float]


def test_json_object_keeps_the_largest_safe_integer():
    assert json_object(['{"id": 9007199254740991}']) == {"id": 2**53 - 1}


def test_json_object_without_an_operand_is_empty():
    assert json_object([]) == {}


@pytest.mark.parametrize(
    "texts, reason",
    [
        (["{}", "{}"], "takes one JSON object"),
        (["{nope"], "invalid JSON"),
        (['{"n": NaN}'], "invalid JSON"),
        (['{"n": 1e999}'], "invalid JSON"),
        (['{"n": ' + "1" * 400 + "}"], "invalid JSON"),
        (["[1]"], "JSON must be an object"),
        (['{"id": 9007199254740993}'], "invalid JSON"),
        (['{"n": 1e20}'], "invalid JSON"),
        (["[" * 100_000 + "]" * 100_000], "invalid JSON"),
    ],
)
def test_json_object_refuses(texts: list[str], reason: str):
    with pytest.raises(ValueError) as caught:
        json_object(texts)
    assert str(caught.value) == reason


INPUTS = (
    FlagInput("--name", "name", "str"),
    FlagInput("--count", "count", "int"),
    FlagInput("--ratio", "ratio", "float"),
    FlagInput("--tags", "tags", "str", many=True),
    FlagInput("--meta", "meta", "json"),
    FlagInput("--draft", "isDraft", "bool", negation="--no-draft"),
)


def _view(*typed: tuple[str, FlagValue]) -> FlagView:
    bag: FlagBag[FlagValue] = FlagBag()
    for dest, value in typed:
        if dest == "tags":
            bag.setdefault(dest, [])
            bag[dest].append(value)
        else:
            bag[dest] = value
        bag.occurrences.append((dest, value))
    return FlagView(bag)


def test_flag_object_reads_each_kind_under_its_property():
    view = _view(
        ("name", "pear"),
        ("count", "7"),
        ("ratio", "2.0"),
        ("tags", "a"),
        ("tags", "b,c"),
        ("meta", '{"k": [1, null]}'),
        ("draft", True),
    )
    assert flag_object(INPUTS, view, []) == {
        "name": "pear",
        "count": 7,
        "ratio": 2,
        "tags": ["a", "b,c"],
        "meta": {"k": [1, None]},
        "isDraft": True,
    }


@pytest.mark.parametrize(
    "words, value",
    [
        (['a "b" c'], 'a "b" c'),
        (["a", "b"], ["a", "b"]),
    ],
)
def test_flag_object_sends_one_value_alone_where_the_schema_takes_either(
    words: list[str], value: JsonValue
):
    inputs = (
        FlagInput("--tags", "tags", "str", many=True, bare_when_one=True),
    )
    view = _view(*(("tags", word) for word in words))
    assert flag_object(inputs, view, []) == {"tags": value}


def test_one_value_after_the_no_spelling_stays_a_list_of_one():
    inputs = (
        FlagInput(
            "--tags",
            "tags",
            "str",
            many=True,
            bare_when_one=True,
            negation="--no-tags",
        ),
    )
    view = _view(("no_tags", True), ("tags", "a"))
    assert flag_object(inputs, view, []) == {"tags": ["a"]}
    assert flag_object(inputs, _view(("tags", "a")), []) == {"tags": "a"}


def test_flag_object_leaves_out_what_was_not_typed():
    assert flag_object(INPUTS, _view(), []) == {}


def test_a_list_options_no_spelling_sends_it_empty_and_counts_as_given():
    inputs = (
        FlagInput(
            "--tags",
            "tags",
            "str",
            many=True,
            negation="--no-tags",
            required=True,
        ),
    )
    emptied = _view(("no_tags", True))
    assert flag_object(inputs, emptied, []) == {"tags": []}
    given = _view(("tags", "a"), ("no_tags", True))
    assert flag_object(inputs, given, []) == {"tags": ["a"]}
    with pytest.raises(ValueError, match="'--tags' or '--no-tags'"):
        flag_object(inputs, _view(), [])


@pytest.mark.parametrize(
    "typed, value",
    [
        ((("draft", True), ("no_draft", True)), False),
        ((("no_draft", True), ("draft", True)), True),
    ],
)
def test_flag_object_takes_the_last_spelling_of_a_boolean(
    typed: tuple[tuple[str, FlagValue], ...], value: JsonValue
):
    assert flag_object(INPUTS, _view(*typed), []) == {"isDraft": value}


@pytest.mark.parametrize("word, value", [("true", True), ("false", False)])
def test_flag_object_reads_a_boolean_without_a_negation_by_its_word(
    word: str, value: bool
):
    inputs = (FlagInput("--draft", "isDraft", "bool"),)
    assert flag_object(inputs, _view(("draft", word)), []) == {
        "isDraft": value
    }


@pytest.mark.parametrize(
    "inputs, typed, texts, reason",
    [
        (INPUTS, (), ["extra"], "unrecognized arguments: extra"),
        (
            (
                FlagInput(
                    "--draft",
                    "d",
                    "bool",
                    negation="--no-draft",
                    required=True,
                ),
            ),
            (),
            [],
            "option '--draft' or '--no-draft' is required",
        ),
        (
            INPUTS,
            (("count", "9007199254740993"),),
            [],
            "--count: 9007199254740993 is past the largest safe integer",
        ),
        (
            INPUTS,
            (("ratio", "1e400"),),
            [],
            "--ratio: 1e400 is not a finite number",
        ),
        (INPUTS, (("meta", "{"),), [], "--meta: invalid JSON"),
    ],
)
def test_flag_object_refuses(
    inputs: tuple[FlagInput, ...],
    typed: tuple[tuple[str, FlagValue], ...],
    texts: list[str],
    reason: str,
):
    with pytest.raises(ValueError) as caught:
        flag_object(inputs, _view(*typed), texts)
    assert str(caught.value) == reason


def test_a_value_that_is_not_utf8_is_text_in_json():
    assert json_object(['{"q\udcff": "a\udcff"}']) == {"q\ufffd": "a\ufffd"}
    flags = FlagView(FlagBag({"q": "a\udcff"}), None)
    inputs = (FlagInput("--q", "q", "str"),)
    assert flag_object(inputs, flags, []) == {"q": "a\ufffd"}
