from collections.abc import Iterable
from typing import Any

from mirage.accessor.base import SessionAccessor
from mirage.accessor.responses import ResponseCache
from mirage.cache.index.constants import LISTING_TRUST_WINDOW
from mirage.vfs.jaeger.config import JaegerConfig


class JaegerAccessor(SessionAccessor):
    def __init__(self, config: JaegerConfig) -> None:
        super().__init__(timeout=config.timeout)
        self.config = config
        self.service_names = ResponseCache[int, list[str]](
            LISTING_TRUST_WINDOW
        )
        self.services_started: int | None = None

    def caches(self) -> Iterable[ResponseCache[Any, Any]]:
        return (self.service_names,)
