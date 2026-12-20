// backend/test/config.test.ts: tests of configuration loading
//
// Description:
// Pins loadConfig: defaults, database URL construction, deployment overrides,
// bootstrap failures that list every problem, and the runtime mode rules (aws
// by default, no AWS value required in local mode, no fallback from aws to
// local).
//
// Author: id774 (More info: https://id774.net)
// Source Code: https://github.com/id774/spa-reference
// License: The GPL version 3, or LGPL version 3 (Dual License).
// Contact: idnanashi@gmail.com
//
// Running the tests:
//     Run the whole backend suite:
//         npm run test -w @spa-ref/backend
//
//     Run this file:
//         npm run test -w @spa-ref/backend -- test/config.test.ts
//
// Test Cases:
//     - Defaults and overrides
//     - A single delivery attempt with no retry delays
//     - Database URL from parts with encoded credentials
//     - Bootstrap failure on missing or invalid values
//     - Runtime mode selection and its validation
//     - Validation and defaults of the listen host, log level, and database port
//
// Requirements:
// - Node.js 24 or later
// - TypeScript 5.9.3
// - See backend/package.json for workspace dependencies
// - A PostgreSQL-compatible test database (TEST_DATABASE_URL, default
//   postgresql://postgres:postgres@localhost:5432/spa_test)
//
// Version History:
// v1.2 2026-12-20
//      Cover the database TLS mode, and the validation and defaults of the
//      listen host, log level, database port, and poll interval.
// v1.1 2026-12-10
//      Cover a single delivery attempt without retry delays.
// v1.0 2026-10-03
//      Initial release.

import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, type AwsConfig, type LocalConfig } from '../src/common/config.js';

function aws(env: Record<string, string | undefined>): AwsConfig {
  const config = loadConfig(env);
  if (config.mode !== 'aws') throw new Error('expected aws mode');
  return config;
}

function local(env: Record<string, string | undefined>): LocalConfig {
  const config = loadConfig(env);
  if (config.mode !== 'local') throw new Error('expected local mode');
  return config;
}

const valid = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  COGNITO_ISSUER: 'https://cognito-idp.ap-northeast-1.amazonaws.com/pool/',
  COGNITO_CLIENT_ID: 'client',
  COGNITO_USERINFO_ENDPOINT: 'https://auth.example.com/oauth2/userInfo',
  AWS_REGION: 'ap-northeast-1',
  S3_BUCKET: 'bucket',
  SES_SENDER: 'noreply@example.com',
  SNS_TOPIC_ARN: 'arn:aws:sns:ap-northeast-1:111111111111:topic',
};

describe('configuration', () => {
  it('resolves defaults from DETAILED_DESIGN and POLICY', () => {
    const config = aws(valid);
    expect(config.attachments.maxBytes).toBe(10 * 1024 * 1024);
    expect(config.outbox).toMatchObject({
      pollIntervalMs: 5000,
      maxAttempts: 5,
      retryDelaysSeconds: [30, 120, 600, 1800],
      claimLeaseSeconds: 60,
      providerTimeoutMs: 15000,
    });
    expect(config.cognito.issuer).toBe('https://cognito-idp.ap-northeast-1.amazonaws.com/pool');
    expect(config.cognito.jwksUri).toBe(
      'https://cognito-idp.ap-northeast-1.amazonaws.com/pool/.well-known/jwks.json',
    );
    expect(config.routing).toEqual({
      requests: 'local',
      approvals: 'local',
      attachments: 'local',
      audit: 'local',
    });
  });

  it('builds the database URL from parts and encodes credentials', () => {
    const { DATABASE_URL: _ignored, ...rest } = valid;
    const config = aws({
      ...rest,
      DB_HOST: 'db.internal',
      DB_NAME: 'spa',
      DB_USERNAME: 'app user',
      DB_PASSWORD: 'p@ss/word',
    });
    expect(config.database.url).toBe('postgresql://app%20user:p%40ss%2Fword@db.internal:5432/spa');
  });

  it('adds verified TLS to a database URL built from DB_* settings', () => {
    const { DATABASE_URL: _ignored, ...rest } = valid;
    const parts = {
      ...rest,
      DB_HOST: 'db.internal',
      DB_NAME: 'spa',
      DB_USERNAME: 'app user',
      DB_PASSWORD: 'p@ss/word',
    };
    expect(aws({ ...parts, DB_SSL_MODE: 'verify-full' }).database.url).toBe(
      'postgresql://app%20user:p%40ss%2Fword@db.internal:5432/spa?sslmode=verify-full',
    );
    expect(aws({ ...parts, DB_SSL_MODE: 'disable' }).database.url).toBe(
      'postgresql://app%20user:p%40ss%2Fword@db.internal:5432/spa?sslmode=disable',
    );
  });

  it('validates DB_PORT for a database URL built from DB_* settings', () => {
    const { DATABASE_URL: _ignored, ...rest } = valid;
    const parts = {
      ...rest,
      DB_HOST: 'db.internal',
      DB_NAME: 'spa',
      DB_USERNAME: 'app',
      DB_PASSWORD: 'secret',
    };
    expect(aws({ ...parts, DB_PORT: '6543' }).database.url).toBe(
      'postgresql://app:secret@db.internal:6543/spa',
    );
    expect(aws({ ...parts, DB_PORT: '' }).database.url).toBe(
      'postgresql://app:secret@db.internal:5432/spa',
    );
    for (const port of ['0', '65536', 'abc']) {
      expect(() => loadConfig({ ...parts, DB_PORT: port }), port).toThrow(
        /DB_PORT must be an integer between 1 and 65535/,
      );
    }
  });

  it('uses the defaults for an empty listen host and log level', () => {
    const config = aws({ ...valid, HOST: '', LOG_LEVEL: '' });
    expect(config.http.host).toBe('0.0.0.0');
    expect(config.logLevel).toBe('info');
    expect(aws({ ...valid, LOG_LEVEL: 'debug' }).logLevel).toBe('debug');
  });

  it('accepts the silent log level, which turns logging off', () => {
    expect(aws({ ...valid, LOG_LEVEL: 'silent' }).logLevel).toBe('silent');
  });

  it('names the accepted log levels when LOG_LEVEL is invalid', () => {
    expect(() => loadConfig({ ...valid, LOG_LEVEL: 'verbose' })).toThrow(
      /LOG_LEVEL must be one of: trace, debug, info, warn, error, fatal, silent/,
    );
  });

  it('rejects an unknown DB_SSL_MODE and a DB_SSL_MODE that cannot apply', () => {
    const { DATABASE_URL: _ignored, ...rest } = valid;
    expect(() =>
      loadConfig({
        ...rest,
        DB_HOST: 'db.internal',
        DB_NAME: 'spa',
        DB_USERNAME: 'app',
        DB_PASSWORD: 'pw',
        DB_SSL_MODE: 'require',
      }),
    ).toThrow(/DB_SSL_MODE must be one of: disable, verify-full/);
    expect(() => loadConfig({ ...valid, DB_SSL_MODE: 'verify-full' })).toThrow(
      /DB_SSL_MODE applies only to a database URL built from the DB_\* settings/,
    );
  });

  it('allows deployment overrides', () => {
    const config = aws({
      ...valid,
      ATTACHMENT_MAX_BYTES: '104857600',
      OUTBOX_MAX_ATTEMPTS: '3',
      OUTBOX_RETRY_DELAYS_SECONDS: '10,20',
    });
    expect(config.attachments.maxBytes).toBe(104857600);
    expect(config.outbox.retryDelaysSeconds).toEqual([10, 20]);
  });

  const attemptSettings: Array<[string, Record<string, string>, number, number[]]> = [
    ['a single attempt with no retry delays', { OUTBOX_MAX_ATTEMPTS: '1' }, 1, []],
    [
      'a single attempt with an empty retry list',
      { OUTBOX_MAX_ATTEMPTS: '1', OUTBOX_RETRY_DELAYS_SECONDS: '' },
      1,
      [],
    ],
    [
      'two attempts with one retry delay',
      { OUTBOX_MAX_ATTEMPTS: '2', OUTBOX_RETRY_DELAYS_SECONDS: '30' },
      2,
      [30],
    ],
    [
      'five attempts with an empty retry list',
      { OUTBOX_MAX_ATTEMPTS: '5', OUTBOX_RETRY_DELAYS_SECONDS: '' },
      5,
      [30, 120, 600, 1800],
    ],
  ];
  for (const [label, override, maxAttempts, retryDelaysSeconds] of attemptSettings) {
    it(`accepts ${label}`, () => {
      const config = aws({ ...valid, ...override });
      expect(config.outbox.maxAttempts).toBe(maxAttempts);
      expect(config.outbox.retryDelaysSeconds).toEqual(retryDelaysSeconds);
    });
  }

  it('rejects a retry delay when a single attempt is configured', () => {
    expect(() =>
      loadConfig({ ...valid, OUTBOX_MAX_ATTEMPTS: '1', OUTBOX_RETRY_DELAYS_SECONDS: '30' }),
    ).toThrow(ConfigError);
  });

  const invalid: Array<[string, Record<string, string>]> = [
    ['an attachment limit above 100 MiB', { ATTACHMENT_MAX_BYTES: '104857601' }],
    ['a zero attachment limit', { ATTACHMENT_MAX_BYTES: '0' }],
    ['a non-numeric attachment limit', { ATTACHMENT_MAX_BYTES: 'big' }],
    ['a retry list that does not match the attempts', { OUTBOX_RETRY_DELAYS_SECONDS: '1,2' }],
    ['a non-numeric retry delay', { OUTBOX_RETRY_DELAYS_SECONDS: '30,x,600,1800' }],
    ['a lease shorter than the provider timeout', { OUTBOX_CLAIM_LEASE_SECONDS: '10' }],
    ['a provider timeout above 15 seconds', { OUTBOX_PROVIDER_TIMEOUT_MS: '20000' }],
    ['a remote capability', { CAPABILITY_REQUESTS_MODE: 'remote' }],
    ['a malformed issuer', { COGNITO_ISSUER: 'not a url' }],
    ['an unknown log level', { LOG_LEVEL: 'verbose' }],
    ['a poll interval above the timer limit', { OUTBOX_POLL_INTERVAL_MS: '2147483648' }],
  ];
  for (const [label, override] of invalid) {
    it(`fails bootstrap for ${label}`, () => {
      expect(() => loadConfig({ ...valid, ...override })).toThrow(ConfigError);
    });
  }

  it('fails bootstrap when required settings are missing, listing every problem', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL[\s\S]*COGNITO_ISSUER[\s\S]*S3_BUCKET/);
  });

  describe('runtime mode', () => {
    it('defaults to aws, so a forgotten APP_MODE never enables the demo identity', () => {
      expect(loadConfig(valid).mode).toBe('aws');
      expect(() => loadConfig({})).toThrow(/COGNITO_ISSUER/);
    });

    it('requires no AWS or Cognito value in local mode and needs no .env', () => {
      const config = local({ APP_MODE: 'local' });
      expect(config.mode).toBe('local');
      expect(config.database.url).toBe(
        'postgresql://postgres:postgres@127.0.0.1:55432/spa_reference',
      );
      expect(config.local.dataDir).toBe('../.local');
      expect(config.http.host).toBe('127.0.0.1'); // loopback only, because demo tokens are accepted
      expect(config).not.toHaveProperty('cognito');
      expect(config).not.toHaveProperty('s3');
    });

    it('honors explicit local settings', () => {
      const config = local({
        APP_MODE: 'local',
        DATABASE_URL: 'postgresql://u:p@localhost:5432/x',
        LOCAL_DATA_DIR: '/tmp/demo',
        HOST: '0.0.0.0',
      });
      expect(config.database.url).toBe('postgresql://u:p@localhost:5432/x');
      expect(config.local.dataDir).toBe('/tmp/demo');
      expect(config.http.host).toBe('0.0.0.0');
    });

    it('still validates the shared settings in local mode', () => {
      expect(() => local({ APP_MODE: 'local', ATTACHMENT_MAX_BYTES: '0' })).toThrow(ConfigError);
      expect(() => local({ APP_MODE: 'local', CAPABILITY_AUDIT_MODE: 'remote' })).toThrow(
        ConfigError,
      );
    });

    it('rejects an unknown mode', () => {
      expect(() => loadConfig({ ...valid, APP_MODE: 'demo' })).toThrow(/APP_MODE/);
      expect(() => loadConfig({ ...valid, APP_MODE: '' })).toThrow(/APP_MODE/);
    });

    it('keeps requiring every AWS value in aws mode and never falls back to local', () => {
      for (const name of [
        'COGNITO_ISSUER',
        'COGNITO_CLIENT_ID',
        'COGNITO_USERINFO_ENDPOINT',
        'AWS_REGION',
        'S3_BUCKET',
        'SES_SENDER',
        'SNS_TOPIC_ARN',
      ]) {
        const { [name]: _removed, ...rest } = valid as Record<string, string>;
        expect(() => loadConfig({ ...rest, APP_MODE: 'aws' }), name).toThrow(new RegExp(name));
      }
      expect(() => loadConfig({ APP_MODE: 'aws' })).toThrow(ConfigError);
    });

    it('requires an explicit database in aws mode', () => {
      const { DATABASE_URL: _ignored, ...rest } = valid;
      expect(() => loadConfig(rest)).toThrow(/DATABASE_URL/);
    });
  });
});
