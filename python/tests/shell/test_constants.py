from mirage.shell.constants import BUILTIN_GROUP
from mirage.shell.types import BuiltinGroup, ShellBuiltin


def test_group_rows_cover_every_builtin():
    assert set(BUILTIN_GROUP) == set(ShellBuiltin)
    assert all(isinstance(g, BuiltinGroup) for g in BUILTIN_GROUP.values())


def test_every_group_has_a_member():
    assert set(BUILTIN_GROUP.values()) == set(BuiltinGroup)
