import pytest
import yaml

from mirage.utils.yaml import _YamlLoader, dump_yaml, parse_yaml


@pytest.mark.parametrize(
    ("source", "expected"),
    [
        ("1e3", 1000),
        ("1E+3", 1000),
        ("1.0e3", 1000),
        ("1.e3", 1000),
        ("+.1e4", 1000),
        ("10000e-1", 1000),
        ("1e-3", 0.001),
        ("-1e3", -1000),
    ],
)
def test_exponent_scalars_are_numbers(source: str, expected: float):
    assert parse_yaml(f"ttl: {source}") == {"ttl": expected}


def test_explicit_strings_stay_strings():
    assert parse_yaml("values: ['1e3', \"1e3\", !!str 1e3]") == {
        "values": ["1e3", "1e3", "1e3"]
    }


def test_json_numbers_are_preserved():
    assert parse_yaml('{"ttl": 1e3, "enabled": true, "optional": null}') == {
        "ttl": 1000,
        "enabled": True,
        "optional": None,
    }


def test_exponent_resolver_does_not_change_pyyaml_safe_load():
    assert parse_yaml("1e3") == 1000
    assert yaml.safe_load("1e3") == "1e3"


@pytest.mark.parametrize(
    "text", ["2026-03-02T09:00:00Z", "2026-03-02 09:00:00", "2026-01-02"]
)
def test_timestamps_stay_strings(text: str):
    assert parse_yaml(f"at: {text}") == {"at": text}


@pytest.mark.parametrize("text", ["yes", "No", "on", "OFF", "="])
def test_words_yaml_1_2_reads_as_text_stay_strings(text: str):
    assert parse_yaml(f"satisfied: [{text}, unclear]") == {
        "satisfied": [text, "unclear"]
    }
    assert yaml.safe_load(dump_yaml({"at": text})) == {"at": text}


def test_only_true_and_false_are_booleans():
    assert parse_yaml("[true, True, false, FALSE]") == [
        True,
        True,
        False,
        False,
    ]


@pytest.mark.parametrize("text", ["a: [1, 2", "a: '\ud800'"])
def test_unreadable_text_raises_yaml_error(text: str):
    with pytest.raises(yaml.YAMLError):
        parse_yaml(text)


@pytest.mark.skipif(not yaml.__with_libyaml__, reason="PyYAML without libyaml")
def test_parse_runs_on_libyaml():
    assert issubclass(_YamlLoader, yaml.cyaml.CParser)


def test_python_object_tags_are_rejected():
    with pytest.raises(yaml.constructor.ConstructorError):
        parse_yaml("!!python/tuple [1, 2]")


@pytest.mark.parametrize(
    "text", ["1e3", "off", "yes", "1_000", "0o17", "2026-01-02", "~", "null"]
)
def test_dumped_strings_read_back_as_strings(text: str):
    doc = {"env": {"VALUE": text}, text: "key"}
    assert parse_yaml(dump_yaml(doc)) == doc


def _aliased(uses: int) -> str:
    return "a: &a x\nb: [" + ", ".join(["*a"] * uses) + "]\n"


def _nested(levels: int) -> str:
    lines = ["a0: &a0 [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]"]
    for i in range(1, levels):
        lines.append(f"a{i}: &a{i} [" + ", ".join([f"*a{i - 1}"] * 10) + "]")
    return "\n".join(lines) + f"\nx: *a{levels - 1}\n"


def _self_aliased(uses: int) -> str:
    return "a: &a [" + "*a, " * uses + "0]\n"


def _reused_block(uses: int) -> str:
    """A spec as js-yaml writes one: an operation's security block
    anchored once and aliased by every other operation."""
    first = (
        "  /p0:\n    get:\n      security: &ref_0\n        - BasicAuth: []\n"
    )
    rest = "".join(
        f"  /p{i}:\n    get:\n      security: *ref_0\n" for i in range(1, uses)
    )
    return f"paths:\n{first}{rest}"


@pytest.mark.parametrize(
    "text",
    [_aliased(1000), _reused_block(133), _nested(5)],
    ids=["1000 uses", "a security block reused 132 times", "5 levels"],
)
def test_aliases_that_add_few_nodes_load(text: str):
    assert parse_yaml(text)


def test_a_reused_block_reads_as_its_value_everywhere():
    doc = parse_yaml(_reused_block(133))
    assert doc["paths"]["/p132"]["get"]["security"] == [{"BasicAuth": []}]


@pytest.mark.parametrize(
    "text", [_nested(6), _nested(9)], ids=["6 levels", "9 levels"]
)
def test_aliases_adding_more_than_the_cap_are_refused(text: str):
    with pytest.raises(yaml.YAMLError) as caught:
        parse_yaml(text)
    assert str(caught.value) == (
        "the document's aliases add more than 1000000 nodes"
    )


@pytest.mark.parametrize("uses", [1, 100])
def test_an_alias_within_its_own_anchor_is_refused(uses: int):
    with pytest.raises(yaml.YAMLError) as caught:
        parse_yaml(_self_aliased(uses))
    assert str(caught.value) == "an alias names a node that holds it"


def test_a_shared_block_merged_into_many_entries_loads():
    mounts = "".join(
        f"  /m{i}:\n    <<: *defaults\n    prefix: p{i}\n" for i in range(60)
    )
    doc = parse_yaml(
        f"defaults: &defaults\n  mode: read\n  ttl: 60\nmounts:\n{mounts}"
    )
    assert doc["mounts"]["/m59"] == {
        "mode": "read",
        "ttl": 60,
        "prefix": "p59",
    }


def test_anchors_nested_too_deep_to_check_are_refused():
    depth = 3000
    nested = "".join(f"&a{i} [" for i in range(depth)) + "1" + "]" * depth
    uses = "".join(f"y{i}: *a{i}\n" for i in range(depth))
    with pytest.raises(yaml.YAMLError):
        parse_yaml(f"x: {nested}\n{uses}")


@pytest.mark.parametrize(
    "text",
    [
        "a: &a\n" + "  <<: *a\n" * 30 + "  k: 0\n",
        "x: {<<: {a: 1}, <<: {b: 2}}\n",
        "bad: {<<: {a: 1}, <<: {b: 2}}\na: &a x\nb: *a\n",
    ],
    ids=["aliasing itself", "without aliases", "beside a shared node"],
)
def test_a_mapping_merged_more_than_once_is_refused(text: str):
    with pytest.raises(yaml.YAMLError) as caught:
        parse_yaml(text)
    assert str(caught.value) == "a mapping has more than one merge key (<<)"


def test_a_document_too_deep_to_compose_is_refused(monkeypatch):
    def deep(self):
        raise RecursionError("maximum recursion depth exceeded")

    monkeypatch.setattr(_YamlLoader, "get_single_node", deep)
    with pytest.raises(yaml.YAMLError) as caught:
        parse_yaml("a: 1")
    assert str(caught.value) == "the document nests too deep"
