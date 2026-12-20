# backend/Dockerfile: container image of the backend
#
# Description:
# Builds the backend image in two stages: a build stage that installs the
# workspaces and compiles the backend, and a runtime stage that installs only
# the production dependencies of the backend workspace and runs as the
# non-root node user.
#
# The runtime stage installs the Amazon RDS certificate authorities, as a
# bundle that Node.js reads through NODE_EXTRA_CA_CERTS and in the system trust
# store that the Prisma migration engine reads, so that database connections
# can verify the Aurora server certificate.
#
# The build context is the repository root. Normal startup never runs
# migrations. They use the separate migrate:deploy command. The container
# listens on port 3000.
#
# Author: id774 (More info: https://id774.net)
# Source Code: https://github.com/id774/spa-reference
# License: The GPL version 3, or LGPL version 3 (Dual License).
# Contact: idnanashi@gmail.com
#
# Build / Run:
#     docker build -f backend/Dockerfile .
#
# Requirements:
# - Docker
# - Build context: the repository root
# - Network access to truststore.pki.rds.amazonaws.com during the build
#
# Version History:
# v1.1 2026-12-20
#      Install the Amazon RDS certificate authorities for verified database TLS.
# v1.0 2026-10-03
#      Initial release.

FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY backend/package.json backend/
COPY frontend/package.json frontend/
COPY packages/ui/package.json packages/ui/
COPY packages/api-client/package.json packages/api-client/
COPY infra/package.json infra/
RUN npm ci
COPY backend backend
# Generates the Prisma client and compiles TypeScript.
RUN npm run build -w @spa-ref/backend

FROM node:24-slim AS runtime
ENV NODE_ENV=production
# Amazon RDS certificate authorities for verified TLS to Aurora. Node.js reads
# the bundle through NODE_EXTRA_CA_CERTS, and the Prisma migration engine reads
# the individual certificates from the system trust store.
ADD https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem \
  /usr/local/share/aws-rds/global-bundle.pem
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && chmod 0644 /usr/local/share/aws-rds/global-bundle.pem \
  && csplit -s -z -f /usr/local/share/ca-certificates/aws-rds- -b '%03d.crt' \
    /usr/local/share/aws-rds/global-bundle.pem \
    '/-----BEGIN CERTIFICATE-----/' '{*}' \
  && update-ca-certificates
ENV NODE_EXTRA_CA_CERTS=/usr/local/share/aws-rds/global-bundle.pem
WORKDIR /app
COPY package.json package-lock.json ./
COPY backend/package.json backend/
COPY frontend/package.json frontend/
COPY packages/ui/package.json packages/ui/
COPY packages/api-client/package.json packages/api-client/
COPY infra/package.json infra/
RUN npm ci --omit=dev --workspace @spa-ref/backend --include-workspace-root=false \
  && npm cache clean --force
COPY --from=build /app/backend/dist backend/dist
COPY backend/prisma backend/prisma
COPY backend/prisma.config.ts backend/prisma.config.ts
USER node
EXPOSE 3000
# Normal startup never runs migrations. They use the separate `migrate:deploy` command.
CMD ["node", "backend/dist/main.js"]
