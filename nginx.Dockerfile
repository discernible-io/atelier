# Nginx TLS sidecar — digest pin aligned with cicd-deployment-standard / peer services.
FROM docker.io/nginx:1.31.9-alpine@sha256:0713660ff64e819a478be0d69ae314e52d21623c93672edd9f381a6e66fd95ff

ARG NODE_ENV=main

# CVE-2026-111497: base image ships brotli-libs 1.2.0; 1.2.1-r0 is in Alpine 3.24.
RUN apk update && apk upgrade --no-cache && \
    apk add --no-cache openssl 'brotli-libs>=1.2.1-r0' 'libcrypto3>=3.5.8-r0' 'libssl3>=3.5.8-r0' && \
    rm /etc/nginx/conf.d/default.conf && \
    mkdir -p /app/certs

COPY nginx/nginx.${NODE_ENV}.conf /etc/nginx/nginx.conf
COPY nginx/docker-entrypoint.d/50-log-rotation.sh /docker-entrypoint.d/50-log-rotation.sh

RUN chmod +x /docker-entrypoint.d/50-log-rotation.sh

ENV NGINX_LOG_MAX_BYTES=104857600 \
    NGINX_LOG_ROTATE_CHECK_SEC=300

RUN chown -R nginx:nginx /etc/nginx/nginx.conf /var/cache/nginx /var/log/nginx /etc/nginx/conf.d /app /docker-entrypoint.d/50-log-rotation.sh

USER nginx
EXPOSE 8787

CMD ["nginx", "-g", "daemon off;"]
