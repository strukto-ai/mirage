import json
from importlib.resources import files

from mirage.runtime.js.quickjs.node import NODE_SHIM, node_preamble


def test_node_shim_uses_the_packaged_guest():
    guest = files("mirage.runtime.js.quickjs").joinpath("shim.js")
    assert NODE_SHIM.encode() == guest.read_bytes()


def test_the_preamble_calls_the_shim_with_argv_and_the_script():
    preamble = node_preamble(["node", "/data/a.js", "x"], "/data/a.js")
    assert preamble == (
        f"std.evalScript({json.dumps(NODE_SHIM)})"
        '(["node", "/data/a.js", "x"], "/data/a.js");'
    )
    assert node_preamble(["node"], None).endswith('(["node"], null);')
