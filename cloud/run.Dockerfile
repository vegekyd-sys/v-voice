# The standard service pack copies this recipe and its allowlist to the artifact.
FROM node:24-bookworm-slim@sha256:1e2a191da7ef812346099744c3eabe9206ad21fdde53e9c2f5d2eaa76aeb60e0
WORKDIR /app
COPY run.mjs ./
COPY node_modules/ws ./node_modules/ws
COPY node_modules/undici ./node_modules/undici
COPY node_modules/opencc-js ./node_modules/opencc-js
COPY node_modules/pinyin-pro ./node_modules/pinyin-pro
USER 1000:1000
CMD ["node", "/app/run.mjs"]
