# Targets: api (default, last stage, Fastify + SQLite) and web (nginx serving web/dist, proxying /api).
# Build: podman build -t bay-api . ; podman build --target web -t bay-web .
FROM docker.io/library/node:24-slim AS build
WORKDIR /app
# toolchain only used if better-sqlite3 has no prebuilt binary for this platform
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci
COPY server server
COPY web web
RUN npm run build -w web
# production deps only, then re-add tsx (the server runs under tsx, there is no server build step)
RUN npm prune --omit=dev \
    && npm install --no-save --no-package-lock --workspace server tsx@4

FROM docker.io/library/nginx:alpine AS web
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/web/dist /usr/share/nginx/html
EXPOSE 80

# last stage = default target
FROM docker.io/library/node:24-slim AS api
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
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# exec form so SIGTERM reaches node (graceful shutdown) and not a shell
CMD ["node", "--import", "tsx", "src/main.ts"]
