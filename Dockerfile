# One image for all four services. SERVICE says which one a container runs.
FROM node:22-alpine

# The LinkedIn poster sends its requests with curl.
RUN apk add --no-cache curl

WORKDIR /app

# Only the package files first, so that a code change does not install everything again.
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY services/watcher/package.json services/watcher/
COPY services/queue-worker/package.json services/queue-worker/
COPY services/approval-ui/package.json services/approval-ui/
COPY services/token-refresher/package.json services/token-refresher/
RUN npm ci --omit=dev && npm cache clean --force

COPY shared shared
COPY services services

USER node
CMD ["sh", "-c", "exec node services/${SERVICE}/index.js"]
