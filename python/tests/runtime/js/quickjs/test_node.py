import json
from importlib.resources import files

from mirage.runtime.js.quickjs.node import (
    NODE_MODULES,
    NODE_SHIM,
    node_preamble,
)


def test_node_shim_uses_the_packaged_guest():
    guest = files("mirage.runtime.js.quickjs").joinpath("shim.js")
    assert NODE_SHIM.encode() == guest.read_bytes()
    modules = files("mirage.runtime.js.quickjs").joinpath("modules.js")
    assert NODE_MODULES.encode() == modules.read_bytes()


def test_the_preamble_calls_the_shim_with_argv_the_script_and_the_modules():
    preamble = node_preamble(["node", "/data/a.js", "x"], "/data/a.js")
    assert preamble == (
        f"std.evalScript({json.dumps(NODE_SHIM)})"
        '(["node", "/data/a.js", "x"], "/data/a.js", '
        f"{json.dumps(NODE_MODULES)});"
    )
    assert node_preamble(["node"], None).endswith(
        f'(["node"], null, {json.dumps(NODE_MODULES)});'
    )
