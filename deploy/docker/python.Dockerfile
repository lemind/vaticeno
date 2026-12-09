# The Python side from one image (spec 012 T1229): status page, settlement workers, statistics reader, load stub.
# The escrow ABIs live in settle/chain.py, so no contract build output comes in.
FROM python:3.12-slim-bookworm

WORKDIR /app
COPY pyproject.toml ./
RUN pip install --no-cache-dir ".[status,settle,stats]" && rm -rf build *.egg-info
COPY settle ./settle
COPY status ./status
COPY stats ./stats
COPY load/stub ./load/stub
COPY docs/progress.md ./docs/progress.md

ARG COMMIT=unknown
ARG BUILT_AT=unknown
RUN printf '{"commit":"%s","deployed_at":"%s","node":null,"version":null}\n' "$COMMIT" "$BUILT_AT" > .build-info.json

RUN useradd --uid 10001 --no-create-home app
USER app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
EXPOSE 3001
CMD ["uvicorn", "status.app:app", "--host", "0.0.0.0", "--port", "3001"]
