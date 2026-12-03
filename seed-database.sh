#!/usr/bin/env bash
set -euo pipefail

echo "[seed] Starting required services..."
NODE_ENV=development \
SEED_TABLES_ON_STARTUP="${SEED_TABLES_ON_STARTUP:-true}" \
docker compose up -d postgres redis user-service table-service order-service chat-service inventory-service api-gateway

echo "[seed] Waiting a few seconds for services to initialize..."
sleep 10

# The service images ship without npm/npx (see their Dockerfiles), so call the Prisma CLI and the
# seed script directly.
echo "[seed] Seeding inventory-service..."
docker compose exec -T inventory-service sh -lc "./node_modules/.bin/prisma db push && node prisma/seed.js"

echo "[seed] Seeding order-service (menu + promotions + recipes)..."
docker compose exec -T order-service sh -lc "./node_modules/.bin/prisma db push --accept-data-loss && node prisma/seed.js"

echo "[seed] Database seed completed."
echo "[seed] Default users are auto-seeded by user-service (TestAccountSeeder)."
echo "[seed] Default tables are auto-seeded by table-service (TableDataSeeder)."
