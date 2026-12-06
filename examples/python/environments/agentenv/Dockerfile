FROM python:3.12-slim
RUN pip install --no-cache-dir uv
RUN uv venv /opt/mirage && uv pip install --python /opt/mirage --no-cache mirage-ai
WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN UV_PROJECT_ENVIRONMENT=/opt/env uv sync --locked --no-dev --no-cache
COPY *.py ./
ENV VFS_MIRAGE_PYTHON=/opt/mirage/bin/python
CMD ["/opt/env/bin/python", "main.py"]
