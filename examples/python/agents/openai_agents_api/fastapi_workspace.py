from fastapi import FastAPI
from openai import AsyncOpenAI
from openai.lib.beta.agents import function_tool
from pydantic import BaseModel

from mirage import MountMode, Workspace
from mirage.vfs.ram import RAMVFS

app = FastAPI()


class RunRequest(BaseModel):
    task: str
    input_text: str


async def run_in_workspace(
    client: AsyncOpenAI, workspace: Workspace, task: str
) -> dict[str, str]:
    @function_tool
    async def run_command(command: str) -> dict[str, str | int]:
        """Run a shell command in this Mirage workspace and return its output."""
        result = await workspace.shell(command)
        return {
            "stdout": await result.stdout_str(),
            "stderr": await result.stderr_str(),
            "exit_code": result.exit_code,
        }

    stream = await client.beta.agents.sessions.create(
        agent={"model": "gpt-6-luna", "tools": [run_command.definition]},
        environment={"type": "none"},
        input=task,
        tool_handlers={run_command.name: run_command},
        stream=True,
    )
    async with stream:
        result = await stream.get_final_result()
    return {"session_id": result.session_id, "answer": result.output_text}


@app.post("/run")
async def run(request: RunRequest) -> dict[str, str]:
    workspace = Workspace(
        {"/workspace": RAMVFS()}, mode=MountMode.WRITE, network=False
    )
    try:
        seed = await workspace.shell(
            "cat > /workspace/input.txt", stdin=request.input_text.encode()
        )
        if seed.exit_code:
            raise RuntimeError(await seed.stderr_str())
        async with AsyncOpenAI() as client:
            return await run_in_workspace(client, workspace, request.task)
    finally:
        await workspace.close()
