FROM node:22.14.0-bookworm-slim AS build
WORKDIR /app

RUN npm install -g pnpm@11.21.0

COPY . .

RUN pnpm install --frozen-lockfile
RUN PORT=3000 BASE_PATH=/ pnpm run railway:build

FROM node:22.14.0-bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080

# pnpm itself is only installed in the `build` stage above and is NOT
# preserved by any of the COPY --from=build lines below, so without this the
# preDeployCommand ("pnpm --filter @workspace/db push-force", configured in
# Railway's service settings, not in this file) fails immediately with
# "pnpm: No such file or directory" before the app ever starts.
RUN npm install -g pnpm@11.21.0

# Fonts for server-drawn charts (vision agent: sharp renders SVG text with
# fontconfig). Without them the bar numbers and price axis come out blank and
# the model can't read prices off the picture.
RUN apt-get update \
  && apt-get install -y --no-install-recommends fontconfig fonts-dejavu-core \
  && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/artifacts/api-server/dist ./artifacts/api-server/dist
# ASHHEADS layer art + manifest (services/ashheads/catalog.ts reads them at runtime)
COPY --from=build /app/artifacts/api-server/assets ./artifacts/api-server/assets
COPY --from=build /app/artifacts/wick-betts/dist/public ./artifacts/wick-betts/dist/public
COPY --from=build /app/node_modules ./node_modules
# Packages the API bundle leaves external (sharp, @irys/*: see build.mjs) are
# linked from the api-server's own node_modules, not hoisted to the root, so
# Node can't find them from dist/ without this. The links point into the root
# node_modules/.pnpm copied above.
COPY --from=build /app/artifacts/api-server/node_modules ./artifacts/api-server/node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/pnpm-workspace.yaml ./pnpm-workspace.yaml

# lib/db's own source is required at runtime too: the preDeployCommand runs
# `pnpm --filter @workspace/db push-force`, which needs this workspace
# package's package.json (to resolve the filter + the "push-force" script)
# and drizzle.config.ts + src/schema (drizzle-kit reads these from disk, not
# from node_modules) to actually diff/push the schema against DATABASE_URL.
COPY --from=build /app/lib/db/package.json ./lib/db/package.json
COPY --from=build /app/lib/db/drizzle.config.ts ./lib/db/drizzle.config.ts
COPY --from=build /app/lib/db/src ./lib/db/src
# The migrations themselves: the preDeployCommand's `drizzle-kit migrate` reads
# ./drizzle/meta/_journal.json and failed on every deploy without them (the boot
# migrator reads its own copy in dist/migrations).
COPY --from=build /app/lib/db/drizzle ./lib/db/drizzle

EXPOSE 8080

CMD ["node", "artifacts/api-server/dist/index.mjs"]
