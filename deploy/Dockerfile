# Noam: the full self-host image, server plus the browser app.
#
# `app/apps/server/Dockerfile` builds the server alone (the API, sync and the
# server-rendered pages). This one adds the web client (`pnpm --filter desktop
# build:web` -> `dist-web/`) and sets WEB_APP_DIR so the same process serves it
# on the same origin. One image, one port, one hostname.
#
# Build context MUST be the repo root, for the same reason as the server image:
# the server and the web client are workspaces of one pnpm monorepo.
#
#   docker build -f deploy/Dockerfile -t noam .
#
# Run it exactly like the server image (see docs/DEPLOY.md), then open
# BETTER_AUTH_URL in a browser.

# ---- build: install deps for both workspaces, compile, prune --------------
FROM node:22-alpine AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /repo/app

# Lockfile-only layer: dependency downloads stay cached until the lockfile
# itself changes.
COPY app/package.json app/pnpm-lock.yaml app/pnpm-workspace.yaml ./
RUN pnpm fetch

COPY app/packages/contracts ./packages/contracts
COPY app/apps/server ./apps/server
COPY app/apps/desktop ./apps/desktop
# `--ignore-scripts` (here and on `deploy`) skips the root `prepare` hook: it
# installs git hooks into a checkout, and the image has neither the checkout
# nor the script. esbuild's own install script is the one Vite needs, so it is
# rebuilt explicitly afterwards. argon2 ships prebuilt binaries and needs none.
RUN pnpm install --frozen-lockfile --offline --ignore-scripts --filter server --filter desktop \
 && pnpm rebuild esbuild
RUN pnpm --filter server run build
RUN pnpm --filter desktop run build:web
RUN pnpm --filter server --prod deploy --legacy --ignore-scripts /out

# ---- runtime: node, the deployed server bundle and the static web build ---
FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out ./
COPY --from=build /repo/app/apps/desktop/dist-web ./web

ENV PORT=3010
ENV WEB_APP_DIR=/app/web
EXPOSE 3010

# Same heap bound as the server image; see the note there. Raise it with
# NODE_OPTIONS if the load harness (deploy/load/README.md) shows GC pressure.
ENV NODE_OPTIONS="--max-old-space-size=512"

# Run as the image's unprivileged user, not root.
USER node

CMD ["node", "dist/index.js"]
