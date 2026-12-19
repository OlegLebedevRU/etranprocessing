FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS builder

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig.json vite.config.ts vitest.config.ts ./
COPY src/ ./src/
COPY public/ ./public/
RUN npm test && npm run build

# Artifact image only: production extracts /dist into the existing Nginx mount.
FROM scratch
COPY --from=builder /app/dist /dist