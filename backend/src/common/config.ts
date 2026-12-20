// backend/src/common/config.ts: typed configuration loader
//
// Description:
// Resolves the process environment once into typed, validated configuration
// for the local or aws mode. Missing or invalid required values fail bootstrap
// with a ConfigError. AWS settings are required in aws mode only and never
// fall back to local mode.
//
// Domain and application code receive this typed configuration and never read
// the environment. The settings and defaults are documented in
// doc/CONFIGURATION.md.
//
// Author: id774 (More info: https://id774.net)
// Source Code: https://github.com/id774/spa-reference
// License: The GPL version 3, or LGPL version 3 (Dual License).
// Contact: idnanashi@gmail.com
//
// Environment Variables:
//     See doc/CONFIGURATION.md and .env.example for every setting.
//
// Requirements:
// - Node.js 24 or later
// - TypeScript 5.9.3
// - See backend/package.json for workspace dependencies
//
// Version History:
// v1.2 2026-12-20
//      Add DB_SSL_MODE to choose plain or verified TLS connections for a URL
//      built from the DB_* settings. Validate LOG_LEVEL, DB_PORT, and the upper
//      limit of OUTBOX_POLL_INTERVAL_MS, and use the defaults for an empty HOST
//      or DB_PORT.
// v1.1 2026-12-10
//      Allow one delivery attempt without retry delays.
// v1.0 2026-10-03
//      Initial release.

import { z } from 'zod';

export const CAPABILITY_NAMES = ['requests', 'approvals', 'attachments', 'audit'] as const;
export type CapabilityName = (typeof CAPABILITY_NAMES)[number];

export const APP_MODES = ['local', 'aws'] as const;
export type AppMode = (typeof APP_MODES)[number];

export const DB_SSL_MODES = ['disable', 'verify-full'] as const;
// The Pino levels, and silent, which turns logging off.
export const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'] as const;

interface BaseConfig {
  http: { host: string; port: number };
  logLevel: string;
  database: { url: string };
  attachments: { maxBytes: number };
  outbox: {
    pollIntervalMs: number;
    maxAttempts: number;
    retryDelaysSeconds: number[];
    claimLeaseSeconds: number;
    providerTimeoutMs: number;
    batchSize: number;
  };
  /** Capability routing, resolved once at startup and immutable afterwards. */
  routing: Readonly<Record<CapabilityName, 'local'>>;
}

/** Production-style mode: Cognito, S3, SES, and SNS. This is the default. */
export interface AwsConfig extends BaseConfig {
  mode: 'aws';
  cognito: {
    issuer: string;
    clientId: string;
    userInfoEndpoint: string;
    jwksUri: string;
  };
  aws: { region: string };
  s3: { bucket: string };
  ses: { sender: string };
  sns: { topicArn: string };
}

/** Local demo mode: no external account or credential. Never for production. */
export interface LocalConfig extends BaseConfig {
  mode: 'local';
  local: { dataDir: string };
}

export type AppConfig = AwsConfig | LocalConfig;

export const LOCAL_DEFAULT_DATABASE_URL =
  'postgresql://postgres:postgres@127.0.0.1:55432/spa_reference';
export const LOCAL_DEFAULT_DATA_DIR = '../.local';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

type Env = Record<string, string | undefined>;

const MIB = 1024 * 1024;
const DEFAULT_RETRY_DELAYS = [30, 120, 600, 1800];

const url = (name: string) =>
  z
    .string({ error: `${name} is required` })
    .url({ error: `${name} must be a URL` })
    .transform((value) => value.replace(/\/+$/, ''));

const positiveInt = (name: string, fallback: number, max = Number.MAX_SAFE_INTEGER) =>
  z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value === '') return fallback;
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > max) {
        ctx.addIssue({
          code: 'custom',
          message: `${name} must be an integer between 1 and ${max}`,
        });
        return z.NEVER;
      }
      return Number(value);
    });

const required = (name: string) =>
  z.string({ error: `${name} is required` }).min(1, { error: `${name} is required` });

function buildDatabaseUrl(env: Env): string | undefined {
  if (env['DATABASE_URL']) return env['DATABASE_URL'];
  const { DB_HOST, DB_PORT, DB_NAME, DB_USERNAME, DB_PASSWORD, DB_SSL_MODE } = env;
  if (!DB_HOST || !DB_NAME || !DB_USERNAME || DB_PASSWORD === undefined) return undefined;
  const credentials = `${encodeURIComponent(DB_USERNAME)}:${encodeURIComponent(DB_PASSWORD)}`;
  const url = `postgresql://${credentials}@${DB_HOST}:${DB_PORT || '5432'}/${DB_NAME}`;
  // verify-full requires TLS and checks the server certificate and host name.
  if (DB_SSL_MODE === 'verify-full') return `${url}?sslmode=verify-full`;
  // disable never uses TLS, whatever the driver defaults or PGSSLMODE say.
  if (DB_SSL_MODE === 'disable') return `${url}?sslmode=disable`;
  return url;
}

function parseRetryDelays(
  value: string | undefined,
  maxAttempts: number | undefined,
): number[] | null {
  if (value === undefined || value === '') return maxAttempts === 1 ? [] : DEFAULT_RETRY_DELAYS;
  const parts = value.split(',').map((part) => part.trim());
  if (parts.some((part) => !/^\d+$/.test(part) || Number(part) < 1)) return null;
  return parts.map(Number);
}

/**
 * Resolves and validates all configuration. Invalid or missing required values
 * cause startup to fail. Such values are not silently normalized or replaced
 * with defaults to enable a required capability.
 */
export function loadConfig(env: Env): AppConfig {
  const problems: string[] = [];
  const collect = <T>(schema: z.ZodType<T>, value: unknown, label: string): T | undefined => {
    const result = schema.safeParse(value);
    if (result.success) return result.data;
    for (const issue of result.error.issues) problems.push(issue.message || label);
    return undefined;
  };

  const port = collect(positiveInt('PORT', 3000, 65535), env['PORT'], 'PORT');
  const maxBytes = collect(
    positiveInt('ATTACHMENT_MAX_BYTES', 10 * MIB, 100 * MIB),
    env['ATTACHMENT_MAX_BYTES'],
    'ATTACHMENT_MAX_BYTES',
  );
  // setTimeout fires at once for a delay above 2^31 - 1 milliseconds.
  const pollIntervalMs = collect(
    positiveInt('OUTBOX_POLL_INTERVAL_MS', 5000, 2_147_483_647),
    env['OUTBOX_POLL_INTERVAL_MS'],
    'OUTBOX_POLL_INTERVAL_MS',
  );
  const maxAttempts = collect(
    positiveInt('OUTBOX_MAX_ATTEMPTS', 5, 20),
    env['OUTBOX_MAX_ATTEMPTS'],
    'OUTBOX_MAX_ATTEMPTS',
  );
  const claimLeaseSeconds = collect(
    positiveInt('OUTBOX_CLAIM_LEASE_SECONDS', 60),
    env['OUTBOX_CLAIM_LEASE_SECONDS'],
    'OUTBOX_CLAIM_LEASE_SECONDS',
  );
  const providerTimeoutMs = collect(
    positiveInt('OUTBOX_PROVIDER_TIMEOUT_MS', 15000, 15000),
    env['OUTBOX_PROVIDER_TIMEOUT_MS'],
    'OUTBOX_PROVIDER_TIMEOUT_MS',
  );
  const batchSize = collect(
    positiveInt('OUTBOX_BATCH_SIZE', 10, 100),
    env['OUTBOX_BATCH_SIZE'],
    'OUTBOX_BATCH_SIZE',
  );
  const retryDelaysSeconds = parseRetryDelays(env['OUTBOX_RETRY_DELAYS_SECONDS'], maxAttempts);
  if (retryDelaysSeconds === null) {
    problems.push(
      'OUTBOX_RETRY_DELAYS_SECONDS must be a comma separated list of positive integers',
    );
  } else if (maxAttempts !== undefined && retryDelaysSeconds.length !== maxAttempts - 1) {
    problems.push(
      'OUTBOX_RETRY_DELAYS_SECONDS must contain exactly OUTBOX_MAX_ATTEMPTS - 1 delay values',
    );
  }
  if (
    providerTimeoutMs !== undefined &&
    claimLeaseSeconds !== undefined &&
    providerTimeoutMs >= claimLeaseSeconds * 1000
  ) {
    problems.push('OUTBOX_CLAIM_LEASE_SECONDS must be longer than OUTBOX_PROVIDER_TIMEOUT_MS');
  }

  const sslMode = env['DB_SSL_MODE'];
  if (sslMode !== undefined && sslMode !== '') {
    if (!(DB_SSL_MODES as readonly string[]).includes(sslMode)) {
      problems.push(`DB_SSL_MODE must be one of: ${DB_SSL_MODES.join(', ')}`);
    }
    if (env['DATABASE_URL'] || buildDatabaseUrl(env) === undefined) {
      problems.push('DB_SSL_MODE applies only to a database URL built from the DB_* settings');
    }
  }

  const modeValue = env['APP_MODE'] ?? 'aws';
  if (!(APP_MODES as readonly string[]).includes(modeValue)) {
    problems.push(`APP_MODE must be one of: ${APP_MODES.join(', ')}`);
  }
  const mode: AppMode = modeValue === 'local' ? 'local' : 'aws';

  const databaseSource =
    buildDatabaseUrl(env) ?? (mode === 'local' ? LOCAL_DEFAULT_DATABASE_URL : undefined);
  const databaseUrl = collect(required('DATABASE_URL or DB_* settings'), databaseSource, 'db');
  // DB_PORT is validated where it is used: in a URL built from the DB_* settings.
  if (!env['DATABASE_URL'] && buildDatabaseUrl(env) !== undefined) {
    collect(positiveInt('DB_PORT', 5432, 65535), env['DB_PORT'], 'DB_PORT');
  }

  // AWS settings are required in aws mode only, and never fall back to local mode.
  const aws =
    mode === 'aws'
      ? {
          issuer: collect(url('COGNITO_ISSUER'), env['COGNITO_ISSUER'], 'COGNITO_ISSUER'),
          clientId: collect(required('COGNITO_CLIENT_ID'), env['COGNITO_CLIENT_ID'], 'client'),
          userInfoEndpoint: collect(
            url('COGNITO_USERINFO_ENDPOINT'),
            env['COGNITO_USERINFO_ENDPOINT'],
            'userinfo',
          ),
          region: collect(required('AWS_REGION'), env['AWS_REGION'], 'region'),
          bucket: collect(required('S3_BUCKET'), env['S3_BUCKET'], 'bucket'),
          sender: collect(required('SES_SENDER'), env['SES_SENDER'], 'sender'),
          topicArn: collect(required('SNS_TOPIC_ARN'), env['SNS_TOPIC_ARN'], 'topic'),
        }
      : undefined;

  for (const name of CAPABILITY_NAMES) {
    const mode = env[`CAPABILITY_${name.toUpperCase()}_MODE`] ?? 'local';
    if (mode !== 'local') {
      problems.push(
        `CAPABILITY_${name.toUpperCase()}_MODE must be "local". Remote capabilities are not part of the current implementation`,
      );
    }
  }

  const logLevel = env['LOG_LEVEL'] || 'info';
  if (!(LOG_LEVELS as readonly string[]).includes(logLevel)) {
    problems.push(`LOG_LEVEL must be one of: ${LOG_LEVELS.join(', ')}`);
  }

  if (problems.length > 0) {
    throw new ConfigError(`Invalid configuration:\n- ${problems.join('\n- ')}`);
  }

  const base: BaseConfig = {
    http: {
      host: env['HOST'] || (mode === 'local' ? '127.0.0.1' : '0.0.0.0'),
      port: port as number,
    },
    logLevel,
    database: { url: databaseUrl as string },
    attachments: { maxBytes: maxBytes as number },
    outbox: {
      pollIntervalMs: pollIntervalMs as number,
      maxAttempts: maxAttempts as number,
      retryDelaysSeconds: retryDelaysSeconds as number[],
      claimLeaseSeconds: claimLeaseSeconds as number,
      providerTimeoutMs: providerTimeoutMs as number,
      batchSize: batchSize as number,
    },
    routing: { requests: 'local', approvals: 'local', attachments: 'local', audit: 'local' },
  };

  if (mode === 'local' || aws === undefined) {
    return {
      ...base,
      mode: 'local',
      local: { dataDir: env['LOCAL_DATA_DIR'] || LOCAL_DEFAULT_DATA_DIR },
    };
  }
  return {
    ...base,
    mode: 'aws',
    cognito: {
      issuer: aws.issuer as string,
      clientId: aws.clientId as string,
      userInfoEndpoint: aws.userInfoEndpoint as string,
      jwksUri: `${aws.issuer as string}/.well-known/jwks.json`,
    },
    aws: { region: aws.region as string },
    s3: { bucket: aws.bucket as string },
    ses: { sender: aws.sender as string },
    sns: { topicArn: aws.topicArn as string },
  };
}
