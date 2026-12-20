# Configuration reference

Every setting the implementation reads, with its default and validation. The
code is the source: [`backend/src/common/config.ts`](../backend/src/common/config.ts)
for the backend, [`frontend/src/app/config.ts`](../frontend/src/app/config.ts)
for the browser, and [`infra/bin/infra.ts`](../infra/bin/infra.ts) for the AWS
stack. A local sample is in [`.env.example`](../.env.example).

## 1. Backend

The backend resolves its configuration once at start-up from environment
variables. Nothing below `main.ts` reads the environment. Invalid or missing
required values fail the start-up, and the message lists every problem found.
Nothing is silently corrected.

| Variable | Required | Default | Purpose | Secret |
| --- | --- | --- | --- | --- |
| `APP_MODE` | no | `aws` | Adapter set: `aws` (Cognito, S3, SES, SNS) or `local` (local demo adapters). Any other value fails the start-up. `npm run demo` sets `local`. The CDK stack sets `aws`. | no |
| `LOCAL_DATA_DIR` | no | `../.local` | Local mode only: directory for attachments and delivery records. The demo launch commands set it to `.local/` in the repository root. An independently started backend can use a different directory. | no |
| `HOST` | no | `0.0.0.0` (`127.0.0.1` in local mode) | Interface to listen on. | no |
| `PORT` | no | `3000` | Port to listen on. Integer `1`-`65535`. | no |
| `LOG_LEVEL` | no | `info` | Log level passed to the logger: `trace`, `debug`, `info`, `warn`, `error`, `fatal`, or `silent`, which turns logging off. Any other value fails the start-up. | no |
| `DATABASE_URL` | one of the two database forms | none | Full PostgreSQL connection URL. Wins over `DB_*` when set. Passed to the driver unchanged. | yes (contains credentials) |
| `DB_HOST` | with `DB_*` | none | Database host. | no |
| `DB_PORT` | no | `5432` | Database port, used with `DB_*`. Integer `1`-`65535`. | no |
| `DB_NAME` | with `DB_*` | none | Database name. | no |
| `DB_USERNAME` | with `DB_*` | none | Database user. URL-encoded when the URL is built. | yes |
| `DB_PASSWORD` | with `DB_*` | none | Database password. URL-encoded when the URL is built. | yes |
| `DB_SSL_MODE` | no | none | TLS for the URL built from `DB_*`. `disable` adds `sslmode=disable` and never uses TLS. `verify-full` uses TLS that verifies the server certificate and host name. When it is unset, the URL carries no TLS parameter and the database driver's defaults apply. It applies only to a URL built from the `DB_*` settings. Setting it together with `DATABASE_URL`, or without the `DB_*` settings, fails the start-up. The CDK stack sets `verify-full`. | no |
| `COGNITO_ISSUER` | yes | none | Issuer URL of the Cognito user pool (`https://cognito-idp.<region>.amazonaws.com/<userPoolId>`). Trailing slashes are removed. The JWKS URL is `<issuer>/.well-known/jwks.json`. | no |
| `COGNITO_CLIENT_ID` | yes | none | App client ID that access tokens must carry as `client_id`. | no |
| `COGNITO_USERINFO_ENDPOINT` | yes | none | Cognito UserInfo endpoint URL, used to obtain the verified email. | no |
| `AWS_REGION` | yes | none | Region for the S3, SES, and SNS clients. | no |
| `S3_BUCKET` | yes | none | Bucket for attachment objects. | no |
| `SES_SENDER` | yes | none | From address of notification email. It must be a verified SES identity. | no |
| `SNS_TOPIC_ARN` | yes | none | Topic that receives the published events. | no |
| `ATTACHMENT_MAX_BYTES` | no | `10485760` (10 MiB) | Maximum attachment size. Integer `1`-`104857600` (100 MiB). | no |
| `OUTBOX_POLL_INTERVAL_MS` | no | `5000` | Delay between outbox polling cycles. Integer `1`-`2147483647`. | no |
| `OUTBOX_MAX_ATTEMPTS` | no | `5` | Automatic delivery attempts before a delivery becomes `FAILED`. Integer `1`-`20`. | no |
| `OUTBOX_RETRY_DELAYS_SECONDS` | no | `30,120,600,1800` (empty when maximum attempts is 1) | Comma-separated delay after each failed attempt. Positive integers, exactly `OUTBOX_MAX_ATTEMPTS - 1` values. When maximum attempts is 1, omit this setting or set it to an empty string. | no |
| `OUTBOX_CLAIM_LEASE_SECONDS` | no | `60` | Lease of a claimed delivery. Integer `>= 1`, and longer than `OUTBOX_PROVIDER_TIMEOUT_MS`. | no |
| `OUTBOX_PROVIDER_TIMEOUT_MS` | no | `15000` | Timeout of one SES or SNS call. Integer `1`-`15000`. | no |
| `OUTBOX_BATCH_SIZE` | no | `10` | Maximum number of deliveries processed per cycle. The worker claims one row immediately before each delivery. Integer `1`-`100`. | no |
| `CAPABILITY_REQUESTS_MODE` | no | `local` | Routing of the Requests capability. | no |
| `CAPABILITY_APPROVALS_MODE` | no | `local` | Routing of the Approvals capability. | no |
| `CAPABILITY_ATTACHMENTS_MODE` | no | `local` | Routing of the Attachments capability. | no |
| `CAPABILITY_AUDIT_MODE` | no | `local` | Routing of the Audit capability. | no |

Notes:

- **Application mode**: `APP_MODE=aws` is the default and keeps every AWS value
  required. There is no fallback to local behavior. In `APP_MODE=local` the
  `COGNITO_*`, `AWS_REGION`, `S3_BUCKET`, `SES_SENDER`, and `SNS_TOPIC_ARN`
  values are neither required nor read, the database defaults to
  `postgresql://postgres:postgres@127.0.0.1:55432/spa_reference` (the
  `compose.yaml` database), and the fixed demo tokens `demo-requester`,
  `demo-approver`, and `demo-administrator` are accepted. Those tokens are
  non-secret demo values, and `aws` mode never accepts them. Local mode is for a
  single machine only. See [`GETTING_STARTED.md`](GETTING_STARTED.md), section 4.
- **Database**: with `DATABASE_URL` unset, the URL is built from `DB_HOST`,
  `DB_NAME`, `DB_USERNAME`, and `DB_PASSWORD`. All four must be set, and
  `DB_PORT` defaults to `5432`. A URL built this way has no query parameters
  unless `DB_SSL_MODE` is set. `disable` adds `sslmode=disable`, and
  `verify-full` adds `sslmode=verify-full`. With `verify-full`, Node.js must
  trust the server certificate. The backend image trusts the Amazon RDS
  certificate authorities through `NODE_EXTRA_CA_CERTS` (see
  [`DEPLOYMENT.md`](DEPLOYMENT.md)).
- **Capability mode**: `local` is the only supported value. Any other value,
  including `remote`, fails the start-up. Routing is fixed for the lifetime of
  the process.
- **AWS credentials** are not application settings. The AWS SDK finds them in
  its standard chain: the ECS task role when deployed, the environment or a
  profile locally.
- **Prisma CLI**: `backend/prisma.config.ts` reads `DATABASE_URL` or the same
  `DB_*` variables for `prisma migrate` and friends. When none is set it falls
  back to a placeholder URL so that `prisma generate` and `prisma validate` work
  without a database. With `DB_SSL_MODE=disable` it adds `sslmode=disable`.
  With `DB_SSL_MODE=verify-full` it adds `sslmode=require&sslaccept=strict`, so
  that the migration engine also requires TLS and verifies the certificate
  against the operating system's trust store.
- **Tests**: `TEST_DATABASE_URL` (default
  `postgresql://postgres:postgres@localhost:5432/spa_test`) is read by the
  backend test suite only. See [`DEVELOPMENT.md`](DEVELOPMENT.md).

## 2. Frontend runtime configuration

The SPA loads `/config.json` before it starts. If any value is missing or is
not a URL where a URL is expected, the SPA shows a configuration error instead
of starting. All values are browser-safe and public: **no secret belongs in this
file**, and the SPA has no client secret.

| `config.json` key | Container environment variable | Purpose |
| --- | --- | --- |
| `authMode` | none | `cognito` or `local`. Required. `local` needs no other key and shows the role-selection sign-in screen. |
| `cognito.clientId` | `COGNITO_CLIENT_ID` | Public app client ID. |
| `cognito.authorizationEndpoint` | `COGNITO_AUTHORIZATION_ENDPOINT` | Cognito authorization endpoint (`.../oauth2/authorize`). |
| `cognito.tokenEndpoint` | `COGNITO_TOKEN_ENDPOINT` | Cognito token endpoint (`.../oauth2/token`). |
| `cognito.logoutEndpoint` | `COGNITO_LOGOUT_ENDPOINT` | Cognito logout endpoint (`.../logout`). |
| `redirectUri` | `APP_REDIRECT_URI` | OAuth redirect URI, `<origin>/auth/callback`. |
| `postLogoutUri` | `APP_POST_LOGOUT_URI` | Return URI after sign-out, `<origin>/signed-out`. |

- **Development**: `frontend/public/config.json` is the file served by
  `npm run dev -w @spa-ref/frontend`. It holds `{"authMode": "local"}` for the
  local demo. To use a real Cognito app client, replace it locally with
  `authMode: "cognito"` and the keys above, and do not commit real values. The
  `cognito.*`, `redirectUri`, and `postLogoutUri` keys are required only when
  `authMode` is `cognito`.
- **Container**: the frontend image does not contain a `config.json`. At
  start-up `frontend/nginx/40-runtime-config.sh` renders it from
  `frontend/nginx/config.json.template` using the six environment variables
  above (it always renders `authMode: "cognito"`), and the container refuses to
  start if any is missing. The CDK stack supplies them (see
  [`DEPLOYMENT.md`](DEPLOYMENT.md)).
- Redirect and sign-out URIs must be registered on the Cognito app client. The
  CDK stack registers `<origin>/auth/callback` and `<origin>/signed-out`.

## 3. CDK context

The AWS stack takes four context values, set with `-c name=value` on the `cdk`
command line or in `infra/cdk.json`. None of them is a secret. They are read in
[`infra/bin/infra.ts`](../infra/bin/infra.ts).

| Context key | Default | Meaning |
| --- | --- | --- |
| `appDomain` | `app.example.com` | Public host name of the application. Used to build the Cognito callback and sign-out URLs. |
| `certificateArn` | none | ACM certificate for the HTTPS listener. With it the stack serves HTTPS on port 443, redirects port 80 to HTTPS, and builds `https` URLs. Without it the stack serves plain HTTP on port 80 and builds `http` URLs, which is meant for non-production use. |
| `sesSenderAddress` | `noreply@example.com` | SES sender address. Becomes the backend's `SES_SENDER` and the SES identity that the task role may send from. |
| `cognitoDomainPrefix` | `spa-reference-example` | Prefix of the Cognito hosted UI domain (`<prefix>.auth.<region>.amazoncognito.com`). It must be unique in the region. |

The placeholder defaults let `npm run synth` work without an AWS account. The
stack's region is `CDK_DEFAULT_REGION` when set, otherwise `ap-northeast-1`.
The account is `CDK_DEFAULT_ACCOUNT` when set.

## 4. Secrets

| Secret | Where it lives | How the application receives it |
| --- | --- | --- |
| AWS credentials | None in configuration. | The ECS task role (deployed) or the AWS SDK's standard chain (local). |
| Aurora username and password | AWS Secrets Manager (the secret generated for the Aurora cluster). | ECS injects them into the backend and migration containers as `DB_USERNAME` and `DB_PASSWORD`. |
| Browser configuration | Nowhere: it contains no secret. | `config.json` as described above. |

Real credentials must never be committed: not in source, in `.env.example`, in
`frontend/public/config.json`, or in an image. `.env` files are ignored by Git.
The backend's logger redacts token and secret fields, and logs contain no
credentials.
