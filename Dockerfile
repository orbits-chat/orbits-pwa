# The orbits PWA: static files behind nginx, which also proxies the orbits server on the same origin (GUIDE 2).
#   docker run -p 8080:8080 -e ORBITS_UPSTREAM=http://orbits:8080 -e ORBITS_S3_ORIGIN=https://s3.example.com ghcr.io/.../orbits-pwa
# Static assets are shared by both nginx architectures; build them once without QEMU.
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# The CSP comes from nginx at run time (deploy/default.conf.template), not from a meta tag fixed at build time.
# ORBITS_FLAVOR=stg or dev: that flavor's icons and app name (docker build --build-arg ORBITS_FLAVOR=stg .)
ARG ORBITS_FLAVOR=prod
RUN ORBITS_FLAVOR=$ORBITS_FLAVOR ORBITS_CSP_META=false npm run build

FROM nginx:1.27-alpine
ENV ORBITS_UPSTREAM=http://orbits:8080 \
    ORBITS_S3_ORIGIN=""
COPY deploy/default.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 8080
