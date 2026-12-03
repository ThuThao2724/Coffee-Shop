FROM node:22-bookworm-slim AS builder
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN npm install -g npm@11.21.2
COPY package*.json ./
RUN npm ci
COPY prisma ./prisma/
RUN npx prisma generate
COPY . .
RUN npm run build
# Ship only runtime packages: jest, the Nest CLI and other dev tools carry vulnerable glob/minimatch/tmp.
RUN npm prune --omit=dev

# Node 22 LTS: Node 20 reached end of life in April 2026 and its images no longer get OS patches.
FROM node:22-bookworm-slim AS runner
# Apply Debian security updates published after the base image was built.
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/package*.json ./
# Generate the Prisma client, then remove npm/npx from the runtime image: the bundled npm ships a
# vulnerable tar (fixed only in tar 8, which no npm release uses yet) and nothing needs npm at run
# time. Start-up (docker-compose.yml) and seed-database.sh call node_modules/.bin/prisma directly.
RUN ./node_modules/.bin/prisma generate   && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
# Run as the unprivileged user shipped with the node image (this service writes nothing to disk).
# The file logger writes to ./logs: create it for the unprivileged user.
RUN mkdir -p /app/logs && chown node:node /app/logs
USER node
EXPOSE 3007
CMD ["node", "dist/main"]
