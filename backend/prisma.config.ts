// backend/prisma.config.ts: Prisma CLI configuration
//
// Description:
// Configures the Prisma CLI (generate, validate, migrate): the schema and
// migration paths and the datasource URL, taken from DATABASE_URL or from the
// DB_* variables. With DB_SSL_MODE=disable, the URL built from the DB_*
// variables never uses TLS. With DB_SSL_MODE=verify-full, it requires TLS and
// verifies the server certificate against the system trust store.
//
// A placeholder URL is used when neither is set so that generate and validate
// work without a database. Application code does not use this file. It
// receives typed configuration instead.
//
// Author: id774 (More info: https://id774.net)
// Source Code: https://github.com/id774/spa-reference
// License: The GPL version 3, or LGPL version 3 (Dual License).
// Contact: idnanashi@gmail.com
//
// Requirements:
// - Node.js 24 or later
// - TypeScript 5.9.3
// - See backend/package.json for workspace dependencies
// - Prisma 7.10.0

import { defineConfig } from 'prisma/config';

const env = process.env;

// Prisma CLI configuration, used only by CLI commands (generate, validate,
// migrate). Application code receives typed configuration instead.
function databaseUrl(): string {
  const sslMode = env['DB_SSL_MODE'];
  const tls = sslMode !== undefined && sslMode !== '';
  if (tls && sslMode !== 'disable' && sslMode !== 'verify-full') {
    throw new Error('DB_SSL_MODE must be one of: disable, verify-full');
  }
  if (env['DATABASE_URL']) {
    if (tls) {
      throw new Error('DB_SSL_MODE applies only to a database URL built from the DB_* settings');
    }
    return env['DATABASE_URL'];
  }
  const { DB_HOST, DB_PORT, DB_NAME, DB_USERNAME, DB_PASSWORD } = env;
  if (DB_HOST && DB_NAME && DB_USERNAME && DB_PASSWORD !== undefined) {
    const credentials = `${encodeURIComponent(DB_USERNAME)}:${encodeURIComponent(DB_PASSWORD)}`;
    const url = `postgresql://${credentials}@${DB_HOST}:${DB_PORT ?? '5432'}/${DB_NAME}`;
    // The migration engine requires TLS and verifies the certificate against the system trust store.
    if (sslMode === 'verify-full') return `${url}?sslmode=require&sslaccept=strict`;
    // disable never uses TLS, where the engine would otherwise prefer it.
    if (sslMode === 'disable') return `${url}?sslmode=disable`;
    return url;
  }
  if (tls) {
    throw new Error('DB_SSL_MODE applies only to a database URL built from the DB_* settings');
  }
  // Placeholder so that `generate` and `validate` work without a database.
  return 'postgresql://postgres:postgres@localhost:5432/spa_reference';
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: databaseUrl() },
});
