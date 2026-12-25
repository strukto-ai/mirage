from dataclasses import dataclass, field

from mirage.io.pipe import BytePipe
from mirage.io.types import ByteSource
from mirage.rs.session import ShellVars
from mirage.workspace.frame import ExecutionFrame
from mirage.workspace.session.session import SessionState


@dataclass(frozen=True, slots=True, eq=False)
class EvaluationContext:
    """One evaluator's state, separate from the session stored by its manager.

    Two contexts are the same evaluation only if they are one object, as in
    TypeScript.
    """

    session: SessionState
    frame: ExecutionFrame = field(default_factory=ExecutionFrame)
    parent: "EvaluationContext | None" = None

    def fork(self) -> "EvaluationContext":
        """An evaluation on a fork of this session: a job or a stage.

        Args:
            None
        """
        session = self.session.fork()
        self.session.lend(session)
        return EvaluationContext(session, self.frame.fork(), self)

    def substitution_pipes(self) -> list[BytePipe]:
        """The pipes of the ``<( )`` open where this evaluation runs, which
        a command may read by path or descriptor: those its running nodes
        hold (``ExecutionFrame.substitution_pipes``) and those a shell's
        descriptor kept (``exec 3< <(cmd)``), its parents' too.

        Args:
            None
        """
        kept = (*self.session.substitutions, *self.session.held_substitutions)
        return [
            *self.frame.substitution_pipes,
            *(c.endpoint.pipe for c in kept if c.endpoint.readable),
            *(self.parent.substitution_pipes() if self.parent else ()),
        ]


def child_context(
    context: EvaluationContext,
    records: ShellVars | None = None,
    stdin: ByteSource | None = None,
) -> EvaluationContext:
    """A child shell's evaluation: the session's subshell and a new frame.

    Args:
        context (EvaluationContext): the parent shell's evaluation.
        records (ShellVars | None): the child's variables when a running
            expansion made them; None copies the session's.
        stdin (ByteSource | None): the input the child reads in its
            parent's place (``ExecutionFrame.fork``).
    """
    return EvaluationContext(
        context.session.subshell(records), context.frame.fork(stdin), context
    )
