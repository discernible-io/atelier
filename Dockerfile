# Node 22.23.4 alpine — digest pin from cicd-deployment-standard.
FROM node:22.23.4-alpine@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914 AS builder
WORKDIR /app
RUN apk add --no-cache git
COPY package.json package-lock.json ./
COPY vendor ./vendor
RUN npm ci
COPY tsconfig.json ./
# Tier JSON is host-mounted from atelier-app; image ships env map + build copies only.
COPY config/custom-environment-variables.json ./config/
COPY api-docs ./api-docs
COPY src ./src
COPY scripts ./scripts
RUN npm run build && npm prune --omit=dev

FROM node:22.23.4-alpine@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914 AS production
# node:alpine ships uid 1000 as "node"; replace with nodeuser so rootless
# Podman volume chown (podman unshare chown 1000:1000) matches the runtime user.
RUN apk update && apk upgrade --no-cache \
  && apk add --no-cache tini git 'libcrypto3>=3.5.8-r0' 'libssl3>=3.5.8-r0' \
  && deluser node \
  && adduser -D -H -u 1000 -s /sbin/nologin nodeuser \
  && mkdir -p /data /app/logs \
  && chown nodeuser:nodeuser /data /app/logs \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /app
COPY --from=builder --chown=nodeuser:nodeuser /app/package.json ./
COPY --from=builder --chown=nodeuser:nodeuser /app/node_modules ./node_modules
COPY --from=builder --chown=nodeuser:nodeuser /app/dist ./dist
COPY --from=builder --chown=nodeuser:nodeuser /app/config ./config
COPY --from=builder --chown=nodeuser:nodeuser /app/api-docs ./api-docs
COPY --from=builder --chown=nodeuser:nodeuser /app/scripts ./scripts
USER nodeuser
ENV NODE_ENV=main
ENV ATELIER_DATA_DIR=/data
# Pod-local only; nginx sidecar terminates TLS on host APP_PORT (8787).
ENV ATELIER_PORT=8080
ENV ATELIER_REQUIRE_BASE_SHA=true
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.ATELIER_PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/index.js"]
