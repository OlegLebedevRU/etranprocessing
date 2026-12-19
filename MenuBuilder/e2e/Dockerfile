FROM python:3.14.11-slim-trixie@sha256:f184ac0582d6fbb935f7398493e0e2dc0a378afb0ee0ce9fe9cf42529e419f76
RUN apt-get update && apt-get -y upgrade && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY mock_gateway.py /app/mock_gateway.py
COPY run_payment_smoke.py /app/run_payment_smoke.py
COPY run_terminal_onboarding.py /app/run_terminal_onboarding.py
RUN mkdir /data && chown 65532:65532 /data
USER 65532:65532

ENV E2E_MOCK_BIND=0.0.0.0 E2E_MOCK_PORT=8080 E2E_MOCK_DB_PATH=/data/mock.sqlite3
EXPOSE 8080
CMD ["python", "/app/mock_gateway.py"]
