from mirage.policy.types import (
    Claimant,
    CommandContext,
    Deny,
    HandOff,
    Occurrence,
)
from mirage.workspace.frame import DryGate, ExecutionFrame


def test_a_fork_starts_empty_and_shares_nothing():
    frame = ExecutionFrame(["warning"], cmdsub_seq=3, cmdsub_status=1)
    child = frame.fork()
    child.diagnostics.append("child")
    child.cmdsub_seq += 1
    assert child.diagnostics == ["child"]
    assert (child.cmdsub_seq, child.cmdsub_status) == (1, 0)
    assert frame == ExecutionFrame(["warning"], cmdsub_seq=3, cmdsub_status=1)


def test_a_dry_gate_answers_its_own_command_once():
    deny = Deny("no")
    answer = (
        CommandContext(command="[", paths=(), argv=("a", "]"), cwd="/"),
        deny,
        (deny,),
    )
    line = HandOff()
    at = Claimant(line, Occurrence(None, "[ a ]", 0, 5))
    frame = ExecutionFrame()
    frame.dry_gate = DryGate(("[", "a", "]"), at, answer)
    same = Claimant(line, Occurrence(None, "[ a ]", 0, 5))
    assert frame.take_dry_gate(("[", "a", "]"), same) == answer
    assert frame.take_dry_gate(("[", "a", "]"), at) is None
    elsewhere = Claimant(line, Occurrence(None, "[ a ]; [ a ]", 7, 12))
    for command, place in (
        (("[", "b", "]"), at),
        (("[", "a", "]"), elsewhere),
        (("[", "a", "]"), None),
    ):
        frame.dry_gate = DryGate(("[", "a", "]"), at, answer)
        assert frame.take_dry_gate(command, place) is None
        assert frame.dry_gate is None
