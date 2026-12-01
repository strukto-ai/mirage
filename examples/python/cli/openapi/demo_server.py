# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
import argparse
import asyncio
import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from aiohttp import web

# A small notes API and its OpenAPI spec, served at /openapi.json:
#
#   ./python/.venv/bin/python examples/python/cli/openapi/demo_server.py --port 8000

SPEC = {
    "openapi": "3.0.3",
    "info": {"title": "Notes API", "version": "1"},
    "paths": {
        "/notes": {
            "get": {
                "operationId": "listNotes",
                "summary": "List the notes.",
                "parameters": [
                    {
                        "name": "tag",
                        "in": "query",
                        "description": "Only the notes with this tag.",
                        "schema": {"type": "string"},
                    }
                ],
            },
            "post": {
                "operationId": "createNote",
                "summary": "Create a note.",
                "description": "Answers the note with its new id.",
                "requestBody": {
                    "required": True,
                    "content": {
                        "application/json": {
                            "schema": {
                                "type": "object",
                                "required": ["title"],
                                "properties": {
                                    "title": {"type": "string"},
                                    "tags": {
                                        "type": "array",
                                        "items": {"type": "string"},
                                    },
                                },
                            }
                        }
                    },
                },
            },
        },
        "/notes/{id}": {
            "parameters": [
                {
                    "name": "id",
                    "in": "path",
                    "required": True,
                    "description": "The note's id.",
                    "schema": {"type": "integer"},
                }
            ],
            "get": {"operationId": "getNote", "summary": "Read a note."},
            "delete": {
                "operationId": "deleteNote",
                "summary": "Delete a note.",
            },
        },
    },
}


def app() -> web.Application:
    notes: dict[int, dict] = {}

    async def spec(request: web.Request) -> web.Response:
        return web.json_response(SPEC)

    async def list_notes(request: web.Request) -> web.Response:
        tag = request.query.get("tag")
        found = [n for n in notes.values() if tag is None or tag in n["tags"]]
        return web.json_response(found)

    async def create_note(request: web.Request) -> web.Response:
        body = await request.json()
        note = {
            "id": len(notes) + 1,
            "title": body["title"],
            "tags": body.get("tags", []),
        }
        notes[note["id"]] = note
        return web.json_response(note, status=201)

    async def get_note(request: web.Request) -> web.Response:
        note = notes.get(int(request.match_info["id"]))
        if note is None:
            return web.json_response({"error": "no such note"}, status=404)
        return web.json_response(note)

    async def delete_note(request: web.Request) -> web.Response:
        notes.pop(int(request.match_info["id"]), None)
        return web.Response(status=204)

    application = web.Application()
    application.router.add_get("/openapi.json", spec)
    application.router.add_get("/notes", list_notes)
    application.router.add_post("/notes", create_note)
    application.router.add_get("/notes/{id}", get_note)
    application.router.add_delete("/notes/{id}", delete_note)
    return application


@asynccontextmanager
async def served(port: int = 0) -> AsyncIterator[str]:
    """The notes API on a local port; yields its origin."""
    runner = web.AppRunner(app())
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", port)
    await site.start()
    bound = runner.addresses[0][1]
    try:
        yield f"http://127.0.0.1:{bound}"
    finally:
        await runner.cleanup()


async def main(port: int) -> None:
    async with served(port) as url:
        print(json.dumps({"spec": f"{url}/openapi.json", "base_url": url}))
        await asyncio.Event().wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Serve the notes API.")
    parser.add_argument("--port", type=int, default=8000)
    asyncio.run(main(parser.parse_args().port))
