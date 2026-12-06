# Targets: api (default, last stage, Fastify + SQLite) and web (nginx serving web/dist, proxying /api).
# Build: podman build --format docker -t bay-api . ; podman build --format docker --target web -t bay-web .
# (--format docker keeps the HEALTHCHECK instruction, which OCI image format drops.)
# Base images are pinned by digest (tag kept for readability). Refresh with dependabot (docker ecosystem) or:
#   podman pull docker.io/library/node:24-slim && podman image inspect --format '{{.Digest}}' node:24-slim
FROM docker.io/library/node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS build
WORKDIR /app
# toolchain only used if better-sqlite3 has no prebuilt binary for this platform
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
# lockfile-exact install; fails if package.json and the lockfile disagree
RUN npm ci
COPY server server
COPY web web
RUN npm run build -w web
# runtime needs production deps only (tsx is a production dependency: the server runs under tsx, no build step)
RUN npm prune --omit=dev

# Web tier: nginx as uid 101, no capabilities, read-only rootfs compatible (writes only to /tmp).
# The bearer token for the demo console is injected by the proxy from DEMO_BAY_TOKEN at start-up (see deploy/nginx.conf.template).
FROM docker.io/library/nginx:alpine@sha256:7fc0fb4af7bf006aeb31aea88069976060f8f0a0a86b667126742cc17f4e31ae AS web
COPY deploy/nginx.main.conf /etc/nginx/nginx.conf
COPY deploy/nginx.conf.template /etc/nginx/bay.conf.template
COPY --from=build /app/web/dist /usr/share/nginx/html
USER 101
EXPOSE 8080
ENTRYPOINT []
CMD ["/bin/sh", "-c", ": \"${DEMO_BAY_TOKEN:?DEMO_BAY_TOKEN must be set}\" && envsubst '${DEMO_BAY_TOKEN}' < /etc/nginx/bay.conf.template > /tmp/bay.conf && exec nginx -g 'daemon off;'"]

# last stage = default target
FROM docker.io/library/node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS api
# NODE_ENV=production makes the server refuse to start without BAY_TOKENS and turns the simulator endpoints off.
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 DB_PATH=/data/bay.db
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/server/package.json server/package.json
COPY --from=build /app/server/src server/src
COPY --from=build /app/server/tsconfig.json server/tsconfig.json
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3000
WORKDIR /app/server
# /api/health is a cheap liveness check and needs no token.
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# exec form so SIGTERM reaches node (graceful shutdown) and not a shell
CMD ["node", "--import", "tsx", "src/main.ts"]
