FROM node:22-alpine AS builder

WORKDIR /app
COPY package*.json ./
RUN npm config set fetch-retries 5 \
  && npm config set fetch-retry-factor 2 \
  && npm config set fetch-retry-mintimeout 20000 \
  && npm config set fetch-retry-maxtimeout 120000 \
  && npm config set fetch-timeout 300000 \
  && npm install
COPY . .
RUN npm run build
# Ship only runtime packages; installing them here keeps npm out of the runtime image.
RUN npm prune --omit=dev

# Node 22 LTS: Node 20 reached end of life in April 2026 and its images no longer get OS patches.
FROM node:22-alpine
# Apply Alpine security updates published after the base image was built, and remove the bundled
# npm/npx: it ships a vulnerable tar (fixed only in tar 8, which no npm release uses yet) and the
# gateway never runs npm.
RUN apk upgrade --no-cache \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /app
COPY --from=builder /app/package*.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

# Run as the unprivileged user shipped with the node image (this service writes nothing to disk).
# The file logger writes to ./logs: create it for the unprivileged user.
RUN mkdir -p /app/logs && chown node:node /app/logs
USER node
EXPOSE 8080
CMD ["node", "dist/main"]
