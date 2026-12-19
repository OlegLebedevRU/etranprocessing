FROM ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f AS uv
FROM python:3.14.11-slim-trixie@sha256:f184ac0582d6fbb935f7398493e0e2dc0a378afb0ee0ce9fe9cf42529e419f76 AS runtime
RUN apt-get update && apt-get -y upgrade && rm -rf /var/lib/apt/lists/*

COPY --from=uv /uv /usr/local/bin/uv
WORKDIR /workspace/MenuBuilder/backend

ENV PATH="/workspace/MenuBuilder/backend/.venv/bin:$PATH" \
    UV_PYTHON_DOWNLOADS=never UV_LINK_MODE=copy

COPY shared/ /workspace/shared/
COPY MenuBuilder/backend/pyproject.toml MenuBuilder/backend/uv.lock ./
COPY MenuBuilder/backend/app/ ./app/
RUN uv sync --locked --no-dev --no-editable --no-cache

EXPOSE 8000

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]

# Verify the same application source in an isolated build container.
FROM runtime AS verification
COPY contracts/hevc-v2/ /workspace/contracts/hevc-v2/
COPY contracts/siplite-camera-v1/ /workspace/contracts/siplite-camera-v1/
COPY MenuBuilder/nginx.conf /workspace/MenuBuilder/nginx.conf
COPY MenuBuilder/backend/tests/ ./tests/
RUN uv sync --locked --no-editable --no-cache
RUN uv run ruff check app && uv run ruff format --check app && uv run pyright app
RUN uv run pytest -q

FROM runtime AS release
