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


@pytest.mark.parametrize(
    "text",
    [_aliased(99), _nested(2), _self_aliased(99)],
    ids=["99 uses", "2 levels", "99 uses within the anchor"],
)
def test_aliases_within_typescripts_limit_load(text: str):
    assert parse_yaml(text)


@pytest.mark.parametrize(
    "text",
    [_aliased(100), _nested(3), _nested(9), _self_aliased(100)],
    ids=["100 uses", "3 levels", "9 levels", "100 uses within the anchor"],
)
def test_aliases_past_typescripts_limit_are_refused(text: str):
    with pytest.raises(yaml.YAMLError) as caught:
        parse_yaml(text)
    assert str(caught.value) == (
        "Excessive alias count indicates a resource exhaustion attack"
    )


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
    ],
    ids=["aliasing itself", "without aliases"],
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
