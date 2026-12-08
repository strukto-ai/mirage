# Mirage at MIRAGE_REF, a branch or a commit on GitHub, built into a wheel.
FROM rust:1-bookworm AS mirage
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3-pip \
  && rm -rf /var/lib/apt/lists/* \
  && pip install --break-system-packages --no-cache-dir "maturin>=1.9,<2"
ARG MIRAGE_REF=main
RUN git init -q /src \
  && git -C /src fetch -q --depth 1 https://github.com/strukto-ai/mirage "$MIRAGE_REF" \
  && git -C /src checkout -q FETCH_HEAD \
  && cd /src/python && maturin build --release --out /wheels

FROM python:3.12-slim
RUN pip install --no-cache-dir uv
COPY --from=mirage /wheels /tmp/wheels
RUN uv venv /opt/mirage \
  && uv pip install --python /opt/mirage --no-cache "$(ls /tmp/wheels/mirage_ai-*.whl)[ssh]" \
  && rm -rf /tmp/wheels
WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN UV_PROJECT_ENVIRONMENT=/opt/env uv sync --locked --no-dev --no-cache
COPY *.py ./
ENV VFS_MIRAGE_PYTHON=/opt/mirage/bin/python
CMD ["/opt/env/bin/python", "main.py"]
