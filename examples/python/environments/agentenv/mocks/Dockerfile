FROM node:24-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git openssl python3 \
  && rm -rf /var/lib/apt/lists/*
COPY --from=ghcr.io/astral-sh/uv:0.9 /uv /usr/local/bin/uv

# Mirage's mocks at MIRAGE_REF, a branch or a commit on GitHub, with only what these load.
ARG MIRAGE_REF=main
WORKDIR /mocks
RUN git init -q /tmp/mirage \
  && git -C /tmp/mirage fetch -q --depth 1 https://github.com/strukto-ai/mirage "$MIRAGE_REF" \
  && git -C /tmp/mirage checkout -q FETCH_HEAD \
  && cp -r /tmp/mirage/world/typescript/src /tmp/mirage/integ/fixtures . \
  && rm -rf /tmp/mirage \
  && npm init -y && npm pkg set type=module \
  && npm install tsx@4.20 graphql@16.11.0 moment@2.31.0 moment-timezone@0.6.6 re2js@2.9.0

WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN UV_PROJECT_ENVIRONMENT=/opt/env uv sync --locked --no-dev --no-cache
COPY *.py ./
COPY mocks ./mocks
ENV PYTHONPATH=/app
CMD ["/opt/env/bin/python", "-m", "mocks.main"]
