export MIRAGE_AUTH_TOKEN="$(/opt/env/bin/python -c 'import secrets; print(secrets.token_hex(16))')"
export MIRAGE_HOME=/tmp/mirage
/opt/mirage/bin/python -m uvicorn mirage.server.daemon:app --host 127.0.0.1 --port 8765 &
until /opt/env/bin/python -c 'import httpx; httpx.get("http://127.0.0.1:8765/v1/health").raise_for_status()' 2>/dev/null; do sleep 0.2; done
exec /opt/env/bin/python /app/agentenv_example.py "$@"
