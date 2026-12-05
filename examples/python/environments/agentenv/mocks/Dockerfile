FROM node:24-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git openssl python3 \
  && rm -rf /var/lib/apt/lists/*
COPY --from=ghcr.io/astral-sh/uv:0.9 /uv /usr/local/bin/uv

# Mirage's mocks, with only what these load.
ARG MIRAGE_REF=main
WORKDIR /mocks
RUN git clone --depth 1 --branch "$MIRAGE_REF" https://github.com/strukto-ai/mirage /tmp/mirage \
  && cp -r /tmp/mirage/integ/server /tmp/mirage/integ/prisma /tmp/mirage/integ/fixtures . \
  && rm -rf /tmp/mirage \
  && npm init -y && npm pkg set type=module \
  && npm install @prisma/client@6.19.3 prisma@6.19.3 tsx@4.20 moment@2.31.0 \
  && for service in linear airtable hubspot gws; do \
    INTEG_DB_URL=file:/tmp/generate.db npx prisma generate --schema "prisma/$service.prisma" || exit 1; \
  done

WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN UV_PROJECT_ENVIRONMENT=/opt/env uv sync --locked --no-dev --no-cache
COPY *.py ./
COPY mocks ./mocks
ENV PYTHONPATH=/app
CMD ["/opt/env/bin/python", "-m", "mocks.main"]
