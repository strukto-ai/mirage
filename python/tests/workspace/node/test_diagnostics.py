import pytest

from mirage.context.session_context import reset_caller, set_current_session
from mirage.shell.parse.scope import ParseScope
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.node.diagnostics import diagnostic_stderr
from mirage.workspace.session.session import SessionState


@pytest.mark.parametrize(
    "line,prefix",
    [
        ("printf x", b"bash: printf: "),
        ("export X=x", b"bash: export: "),
        ("cat f", b"bash: "),
    ],
)
def test_diagnostics_preserve_verbatim_bytes_and_order(line, prefix):
    context = EvaluationContext(SessionState("diagnostic-test"))
    parser = ParseScope()
    try:
        node = parser.parse(line)
        assert diagnostic_stderr(node, context) == b""
        context.frame.diagnostics = [
            b"child warning\n",
            "invalid name",
            b"\xff",
        ]
        assert (
            diagnostic_stderr(node, context)
            == b"child warning\n" + prefix + b"invalid name\n\xff"
        )
    finally:
        parser.release()


def test_substitution_stderr_does_not_read_a_released_session():
    context = EvaluationContext(SessionState("diagnostic-test"))
    ended = SessionState("ended")
    parser = ParseScope()
    ended._line_node = parser.parse("true").named_children[0]
    parser.release()
    token = set_current_session(ended)
    try:
        with pytest.raises(RuntimeError, match="parsed program is released"):
            _ = ended.line_number
        context.frame.diagnostics = [b""]
        assert diagnostic_stderr(None, context) == b""
        context.frame.diagnostics = [b"child warning\n", b"\xff"]
        assert diagnostic_stderr(None, context) == b"child warning\n\xff"
    finally:
        reset_caller(token)
