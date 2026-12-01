FROM python:3.12-slim
RUN pip install --no-cache-dir uv
RUN uv venv /opt/mirage && uv pip install --python /opt/mirage --no-cache mirage-ai
RUN uv venv /opt/env && uv pip install --python /opt/env --no-cache "agentenv-framework-protocol==0.1.690" "mcp>=1.25,<2" httpx
COPY agentenv_example.py start.sh /app/
ENTRYPOINT ["sh", "/app/start.sh"]
CMD ["gateway=http://gateway:18765/mcp"]
