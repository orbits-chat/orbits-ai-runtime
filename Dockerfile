# SPDX-License-Identifier: Apache-2.0
FROM alpine:3.23 AS sandbox
RUN apk add --no-cache python3 py3-libseccomp tzdata && mkdir -m 700 /exchange && chown 1000:1000 /exchange
COPY sandbox/*.py /opt/tools/
USER 1000:1000
CMD ["python3", "-IB", "/opt/tools/server.py"]

FROM --platform=$BUILDPLATFORM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# All locked dependencies are pure JavaScript. No target architecture emulation needed.
RUN npm ci --ignore-scripts --omit=dev --no-fund --no-audit && mkdir -m 700 /state

FROM node:22-alpine AS runner
LABEL org.opencontainers.image.source="https://github.com/orbits-chat/orbits-ai-runtime" \
      org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules/ ./node_modules/
COPY --from=deps --chown=node:node /state /data
COPY --from=deps --chown=node:node /state /exchange
COPY package.json LICENSE ./
COPY src/*.mjs ./src/
USER node
CMD ["node", "src/main.mjs"]
