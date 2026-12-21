from mirage.rs.shell import parse_shell_async
from mirage.shell.parse.parse import parse_program
from mirage.shell.parse.program import ParsedProgram
from mirage.shell.types import TSNodeLike


class ParseScope:
    """The parses one line or one substitution makes, released together.

    A cancelled line is joined before its caller hears back, so the scope
    outlives every tree walking it; TypeScript, which answers the caller
    first, keeps a ``retain`` for that.
    """

    def __init__(self) -> None:
        self._programs: list[ParsedProgram] = []
        self._released = False

    def parse(
        self,
        command: str,
        aliases: frozenset[str] = frozenset(),
        extglob: bool = True,
    ) -> TSNodeLike:
        if self._released:
            raise RuntimeError("parse scope is released")
        program = parse_program(command, aliases, extglob)
        self._programs.append(program)
        return program.root

    async def parse_line(
        self, command: str, aliases: frozenset[str], extglob: bool
    ) -> TSNodeLike:
        """Keep short lines synchronous and register only complete trees."""
        if len(command) < 8192:
            return self.parse(command, aliases, extglob)
        if self._released:
            raise RuntimeError("parse scope is released")
        tree = await parse_shell_async(command, aliases, extglob)
        if self._released:
            raise RuntimeError("parse scope is released")
        program = ParsedProgram(command, tree.root_node)
        self._programs.append(program)
        return program.root

    def release(self) -> None:
        if not self._released:
            self._released = True
            for program in self._programs:
                program.release()
            self._programs.clear()
