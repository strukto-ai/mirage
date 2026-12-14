class PipeClosed(Exception):
    """The reader or writer of a byte pipe has closed.

    Args:
        written (int): how many bytes of the write were taken first.
    """

    def __init__(self, written: int = 0) -> None:
        super().__init__()
        self.written = written


class LineEnded(PipeClosed):
    """A line ended, its output with it, beneath a write to it."""


class MemoryExhausted(Exception):
    """An object a command builds does not fit in its workspace's
    ``max_memory``."""

    def __init__(self) -> None:
        super().__init__("memory exhausted")


class SyncArchiveError(Exception):
    """An ``MSYNC1`` sync archive broke one of its rules.

    Args:
        reason (str): Which rule (``digest``, ``order``, ``truncated``,
            ...), as the guest names it.
    """

    def __init__(self, reason: str) -> None:
        super().__init__(f"sync archive refused: {reason}")
        self.reason = reason
