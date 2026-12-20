# Build and test the extension against the same interpreter as the runtime.
FROM ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f AS uv
FROM python:3.14.11-slim-trixie@sha256:f184ac0582d6fbb935f7398493e0e2dc0a378afb0ee0ce9fe9cf42529e419f76 AS python
WORKDIR /app
FROM python AS build
COPY --from=uv /uv /usr/local/bin/uv
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev make redis-server
COPY pyproject.toml uv.lock Makefile ./
RUN uv sync --frozen --no-install-project
COPY src/ src/
COPY spec/ spec/
COPY app/ app/
COPY tests/hybrid/ tests/hybrid/
COPY tests/fixtures/ tests/fixtures/
COPY tests/test_feedback.c tests/test_ingress_regression.py tests/
COPY openapi*.json ./
RUN uv run --frozen make hybrid-test && uv sync --frozen --no-install-project --no-dev

FROM python
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
ARG SOURCE_REVISION
ARG SOURCE_ARCHIVE_SHA256
LABEL org.opencontainers.image.revision=$SOURCE_REVISION \
      io.l4desk.source-archive-sha256=$SOURCE_ARCHIVE_SHA256
COPY --from=build /app/.venv .venv/
COPY --from=build /app/l4media_native.so ./
COPY app/ app/
COPY spec/ spec/
COPY openapi*.json ./
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
USER 65534:65534
EXPOSE 9000 9100
ENTRYPOINT ["/app/.venv/bin/python", "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "9100", "--workers", "1", "--no-access-log", "--limit-concurrency", "128"]
