# Every Node process from one image (spec 012 T1229): web, bot, publisher, readers, consumer, CLIs and the migration
# hook. Run as production runs it: node --import tsx, no build step (deploy/vaticeno.service).
FROM node:22.22-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
# Run-time packages only (tsx among them): linters, formatters and the type checker stay out (audit.md D3).
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY tsconfig.json ./
COPY drizzle ./drizzle
COPY fixtures ./fixtures
COPY src ./src

# What is running, written at build and never inferred at runtime (003 FR-002); the image's commit tag says the same.
ARG COMMIT=unknown
ARG BUILT_AT=unknown
RUN printf '{"commit":"%s","deployed_at":"%s","node":"%s","version":"%s"}\n' \
      "$COMMIT" "$BUILT_AT" "$(node --version)" "$(node -p 'require("./package.json").version')" > .build-info.json

USER node
ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "--import", "tsx", "src/web/server.ts"]
