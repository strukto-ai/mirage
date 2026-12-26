import asyncio

from mirage import (
    VFS,
    BackendClient,
    FileStat,
    FileType,
    PathSpec,
    ReadFixture,
    Workspace,
    check_read_contract,
)


class ResourceClient(BackendClient):
    def __init__(self) -> None:
        self.files = {"hello.txt": b"Hello from my resource!\n"}


class ResourceVFS(VFS):
    client: ResourceClient

    def __init__(self, client: ResourceClient) -> None:
        super().__init__(name="resource", client=client)

    async def read(self, path: PathSpec) -> bytes:
        key = path.vfs_path.strip("/")
        if not key:
            raise IsADirectoryError(path.virtual)
        if key not in self.client.files:
            raise FileNotFoundError(path.virtual)
        return self.client.files[key]

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        if path.vfs_path.strip("/"):
            await self.read(path)
            raise NotADirectoryError(path.virtual)
        return [
            FileStat(name=name, type=FileType.FILE, size=len(data))
            for name, data in sorted(self.client.files.items())
        ]

    async def stat(self, path: PathSpec) -> FileStat:
        name = path.virtual.rstrip("/").rsplit("/", 1)[-1] or "/"
        if not path.vfs_path.strip("/"):
            return FileStat(name=name, type=FileType.DIRECTORY)
        data = await self.read(path)
        return FileStat(name=name, type=FileType.FILE, size=len(data))


async def main() -> None:
    vfs = ResourceVFS(ResourceClient())
    fixture = ReadFixture(
        file=PathSpec(
            virtual="/resource/hello.txt",
            directory="/resource",
            vfs_path="hello.txt",
        ),
        directory=PathSpec(virtual="/resource", directory="/", vfs_path=""),
        missing=PathSpec(
            virtual="/resource/missing",
            directory="/resource",
            vfs_path="missing",
        ),
        content=vfs.client.files["hello.txt"],
    )
    await check_read_contract(vfs, fixture)
    ws = Workspace({"/resource": vfs})
    try:
        result = await ws.shell("cat /resource/hello.txt")
        assert result.exit_code == 0
        assert await result.stdout_str() == fixture.content.decode()
    finally:
        await ws.close()


if __name__ == "__main__":
    with asyncio.Runner() as runner:
        runner.run(main())
