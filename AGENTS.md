# AGENTS.md

## Pending deploy actions (read first)

Operational notes that must be handled before the next production deploy. **If you are an agent working in this
repo, tell the user about every item below that is still open, whatever the task is**, and before you merge to
`main`, deploy, run `prisma migrate deploy` against production or change anything under `prisma/migrations`, make
sure the user has confirmed each step. Remove an item (in its own commit) only after the user confirms it is done
in production.

- **`20261113120000_add_reputation_and_user_province` (#42) changes `User` and backfills points.** It runs on its own at
  container start. It only adds columns (`provinceId` nullable, `reputationPoints` NOT NULL DEFAULT 0) and the new
  `ReputationEvent` table, then inserts the points earned before the deploy (+10 per approved submission, +2 per plan a
  signed-in user verified, +1 per "útil" vote received) and sets each user's total. Tested on MySQL 8.4 and MariaDB 11
  with existing rows. Before deploying it:
  1. Back up the `User` table (`mysqldump <db> User > user-backup.sql`).
  2. Optionally check what it will award: `SELECT COUNT(*) FROM Submission WHERE status = 'PUBLISHED';`,
     `SELECT COUNT(*) FROM Verification WHERE userId IS NOT NULL;`, `SELECT COUNT(*) FROM ReviewUsefulVote;`.
  If it fails after the DDL, the columns and table stay applied: drop `ReputationEvent` and the two columns (or finish the
  backfill by hand), then `npx prisma migrate resolve --rolled-back|--applied 20261113120000_add_reputation_and_user_province`.
- **`20261112120000_delete_reviews_with_account` deletes data and cannot be undone.** It runs on its own at container
  start. It deletes every review already left without an author by earlier account deletions (with their photos and
  "útil" votes) and makes future account deletions delete the account's reviews. Before deploying it:
  1. Back up the `Review`, `ReviewPhoto` and `ReviewUsefulVote` tables
     (`mysqldump <db> Review ReviewPhoto ReviewUsefulVote > reviews-backup.sql`).
  2. Optionally check how many rows it will delete: `SELECT COUNT(*) FROM Review WHERE userId IS NULL;`.
- **`20261110120000_add_event_location_and_event_favorites` (#37) rewrites the `Favorite` primary key.** It runs on
  its own at container start (`prisma migrate deploy` in the Dockerfile CMD). If it fails, the API does not start and
  Prisma blocks later deploys (P3009, as in #46). It was tested on MySQL 8.4 and MariaDB 11 with existing rows, but
  not on the production database. Before deploying it:
  1. Confirm the production engine and version (`SELECT VERSION();`); it must be MySQL 8.x.
  2. Back up the `Favorite` table (`mysqldump <db> Favorite > favorite-backup.sql`).
  3. If possible, run `prisma migrate deploy` first on a copy of the production database.
  There is no automatic rollback: MySQL commits each DDL statement, so a failure halfway leaves the earlier steps
  applied. Check what ran, finish or undo it by hand, then `npx prisma migrate resolve --applied|--rolled-back <name>`
  (see "Database"). The header of the migration explains each step.

## Architecture

DDL / Clean Architecture with 4 layers. Dependency direction: **domain → application → infrastructure → presentation**.

- `src/domain/{model}/` — entities, value objects, repository interfaces
- `src/application/{model}/` — service interfaces + implementations, errors
- `src/infrastructure/{model}/` — Prisma repositories, mappers; `src/infrastructure/prisma/` for DB client
- `src/presentation/` — two delivery adapters over the same application services:
  - `src/presentation/http/{model}/` — REST: controllers, routes, validators (Zod), request/response DTOs, mappers;
    `http/app.ts` + `http/server.ts` are the Express app and entry point
  - `src/presentation/mcp/` — MCP server for LLM clients (see "MCP" below)
- `src/dependencyInjection/container.ts` — manual DI wiring (no framework)

New models must follow the conventions in `.github/instructions/ddd-*-layer.instructions.md`.

## Prisma (non-standard paths)

- Schema: `src/infrastructure/prisma/schema.prisma`
- Migrations: `src/infrastructure/prisma/migrations`
- Generated client: `src/infrastructure/prisma/generated/` (gitignored)
- Config: `prisma.config.ts` at repo root defines these paths

After schema changes, regenerate:
```
npx prisma generate
```

## Database

MariaDB (not MySQL, not MongoDB). Uses `@prisma/adapter-mariadb`. Connection config in `src/infrastructure/core/config/keys/mysql.ts`.

**Migrations must also run on MySQL 8**: the production database rejected a MariaDB-only construct (a CHECK on
columns used by a foreign key with `ON DELETE CASCADE`, MySQL error 3823). Test hand-written SQL on `mysql:8.4` as
well as MariaDB, and remember MySQL commits each DDL statement, so a failed migration leaves the earlier statements
applied: check what ran, then mark it with `npx prisma migrate resolve --applied <name>` (or `--rolled-back`
after undoing it by hand). **Never edit a migration file after it has run anywhere** (not even a comment): Prisma
stores its checksum and reports it as modified. Put notes in AGENTS.md or in a new migration instead. When a
migration changes an existing table with data (primary keys, NOT NULL columns), add an entry to "Pending deploy
actions" at the top of this file.

The connection parameters (host, user, password, database, port) are parsed from `DATABASE_URL`, which is
also what the Prisma CLI reads (`prisma.config.ts`).

Env vars (see `.env.example`):

- **Required at boot** (the server throws without them): `DATABASE_URL` (`mysql.ts`), `RESEND_API_KEY`,
  `MAIL_FROM`, `MIN_FRONTEND_VERSION` (semver, validated), `S3_ENDPOINT` (URL), `S3_ACCESS_KEY`,
  `S3_SECRET_KEY`, and in production `PUBLIC_API_URL` (`required()` in
  `src/presentation/http/core/config/env.ts`; see "Uploads & files").
- **Needed in practice**: `JWT_SECRET` (required when `NODE_ENV=production`: the API fails at boot without it; only
  local dev has a default), `TRUST_PROXY` (number of reverse proxies in front of the API, default 1: Coolify's Traefik
  = 1, Traefik + Cloudflare = 2; `trust proxy` is never `true`, so a fake `X-Forwarded-For` cannot dodge per-IP rate
  limits), `JWT_EXPIRES_IN` (default `7d`), and `GOOGLE_IOS_CLIENT_ID`,
  `GOOGLE_ANDROID_CLIENT_ID`, `GOOGLE_WEB_CLIENT_ID` for Google login (see "Auth"). `GOOGLE_CLIENT_ID` is no longer read.
- **Optional**: `S3_BUCKET` (`mi-vueltica`), `S3_REGION` (`us-east-1`), `S3_FORCE_PATH_STYLE` (true),
  `UPLOAD_ORPHAN_GRACE_HOURS` (24), `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY` (see "Account
  deletion") and `TEST_LOGIN_ENABLED`, `TEST_LOGIN_EMAIL`, `TEST_LOGIN_PASSWORD` (see "Test login"), `PRIVACY_VERSION` (privacy notice version the test login records; default `2026-11-13`, see "Auth"), `EXPO_ACCESS_TOKEN` and `NEARBY_PUSH_ENABLED` (see "Push"), `AI_MODERATION_API_KEY` and `AI_MODERATION_THRESHOLD` (see "Submissions"). `SENTRY_DSN` turns on error
  reporting (`core/config/monitoring.ts`, imported first in `server.ts`): the error handler reports 5xx and unhandled
  errors, Sentry itself uncaught exceptions; request headers, bodies, query strings, cookies and the user are stripped.

## Seed data

Reference data (Costa Rica provinces, cantons, initial categories) is seeded, not migrated.

- Dev: `npx prisma db seed` or `npm run db:seed` (command configured in `migrations.seed` of `prisma.config.ts`).
- Prod: `npm run db:seed:prod` runs the compiled `dist/infrastructure/prisma/seed/seed.js`; the Docker
  CMD runs it automatically after `prisma migrate deploy` and before the server starts (every deploy).
- Data files (versioned source of truth): `src/infrastructure/prisma/seed/data/geography.ts`
  (`PROVINCES`, `CANTONS`), `src/infrastructure/prisma/seed/data/categories.ts` (`CATEGORIES`) and
  `src/infrastructure/prisma/seed/data/sources.ts` (`SOURCES`: the "Comunidad" `COMMUNITY` source with the fixed id
  `COMMUNITY_SOURCE_ID` from `src/domain/sources/communitySource.ts`; upserted by id with `update: {}`, so it is only
  created and admin renames are kept). Script: `src/infrastructure/prisma/seed/seed.ts`.
- INEC id convention: province id = INEC province code (1-7); canton id = `provinceCode * 100 + cantonCode`
  (101 = San José, 216 = Río Cuarto). 7 provinces / 84 cantons; the seed validates this before writing.
- Idempotent: everything is upserted in one transaction (provinces by id, cantons by id, categories by
  `name`). Renames propagate (`update: { name }`); **nothing is ever deleted**, so existing rows and
  their foreign keys are safe. Categories are only created, never modified.
- When INEC changes the division, edit the data files and redeploy.

## Commands

- `npm run dev` — nodemon + ts-node (entry: `src/presentation/http/server.ts`)
- `npm run build` — `tsc && tsc-alias` (resolves `@/*` path aliases)
- `npm run start` — runs built JS with tsconfig-paths (production debugging)
- `npm run start:prod` — runs built JS directly (Docker CMD)
- `npm run db:seed` (`npx prisma db seed`) — seed geography + categories (dev, ts-node)
- `npm run db:seed:prod` — same seed from built JS (`dist/`), no devDeps needed

No test, lint, or typecheck scripts are configured.

## Path Aliases

`@/*` → `src/*` (configured in `tsconfig.json`, resolved at build by `tsc-alias`).

## Auth

API auth uses JWT (`src/presentation/http/auth/middlewares/jwtAuth.ts`). Extracts `Bearer` token from `Authorization` header, sets `req.user`. Routes apply `jwtAuth` middleware as needed. Login is Google (`POST /auth/google`) or Apple Sign In
(`POST /auth/apple`); both return a JWT.

Google id tokens are verified by `GoogleOAuthProvider` against the audiences it receives from `container.ts`
(`ENV.GOOGLE_IOS_CLIENT_ID`, `GOOGLE_ANDROID_CLIENT_ID`, `GOOGLE_WEB_CLIENT_ID`; empty values are ignored). The web
client id is required for Android: `@react-native-google-signin` only returns an id token when `webClientId` is set,
and that token's `aud` is the web client id (#35). With no client id configured the provider warns at boot and
rejects every Google login (fail closed, 401 `InvalidCredentialsError`). **Email sign-in was dropped** (product
decision on #35, 2026-11-08): users sign in with Google or Apple only, so do not add an email/password or
email-code login without a new decision. The review-only test login (`POST /auth/qa`, see "Test login") stays.
`POST /auth/refresh` only re-signs a still-valid token; there is no refresh-token flow.

**Privacy consent (#7, Ley 8968 art. 5).** `User.privacyVersion` / `privacyAcceptedAt` (nullable) record the notice version the
person accepted. `POST /auth/google` and `/auth/apple` take `privacyVersion`: creating a new account without it is a 400
(`PrivacyConsentRequiredError`); an existing user who sends a different version has it recorded. Every user response has
`privacyAccepted` / `privacyVersion` (existing users have `false` until the app asks them once), and
`POST /me/privacy-consent { version }` accepts a newer version and answers like `GET /me`. The test login records
`ENV.PRIVACY_VERSION` (default `2026-11-13`; keep it equal to the app's `PRIVACY_VERSION`) so reviewers skip the screen.
Revoking consent = deleting the account (`POST /me`). The columns are written only by `recordPrivacyConsent`, never by a profile edit.

## Test login (App Store / Play review)

`POST /api/v1/auth/qa` exists because Apple and Google require a working demo account
for app review, and this app has no email/password login otherwise (only Google/Apple OAuth,
which reviewers cannot exercise as themselves). Credentials live entirely in env vars
(`TEST_LOGIN_ENABLED`, `TEST_LOGIN_EMAIL`, `TEST_LOGIN_PASSWORD`) — there is no password column
on `User` and no migration; the service (`TestLoginService`,
`src/application/auth/services/implementations/TestLoginService.ts`) compares the submitted
email/password against the configured ones with `crypto.timingSafeEqual` and never reveals
whether the email exists.

The route is only mounted when `TEST_LOGIN_ENABLED === "true"` (`auth.route.ts`); with the flag
unset or false, `POST /api/v1/auth/qa` 404s rather than existing-but-rejecting (it is also left out of
the OpenAPI document). `env.ts`
fails fast at boot if the flag is on but the email/password are missing or the password is
shorter than 16 characters, and prints a loud warning banner on every boot while the flag is on.
The route is additionally rate-limited (10 attempts / 15 min per IP,
`src/presentation/http/core/middlewares/rateLimit.ts`), and every successful login is logged
(IP only, never the password).

On first login a `USER`-role account is created ("Cuenta de Prueba") and `PrismaTestAccountSeeder` runs once (#8):
it saves 3 published places and up to 2 upcoming published events, adds one approved suggestion (linked to an existing
place, without making the account its author) and one PENDING suggestion, and a PENDING 5-star review, so reviewers see
Guardados, "Mis vuelticas" and "Mis reseñas" with content. It only uses existing PUBLISHED plans and never publishes
anything; it skips an account that already has favorites or suggestions, and its errors are swallowed so they never
block the token. From
then on it is a completely ordinary user — same `jwtAuth` and `requireRole` checks as any other
account, no special role or bypass.

**Operating rule: turn it on for submission, turn it off as soon as the app is approved.** This
is not a product feature.

## Account deletion

`POST /api/v1/me` (in `profileRouter`, so `jwtAuth`) deletes the caller's account. It is rate-limited
(5 / 15 min per IP) and accepts an optional strict body `{ appleAuthCode?: string }`, sent only by the
iOS client; unknown keys → 400. The response is **204** with no body. Service errors such as
`UserNotFoundError` (404) propagate via `asyncHandler` to the central `errorHandler`.

### Transactional core

`AccountDeletionService` runs in ONE transaction via `IUserDeletionUnitOfWork`
(`src/infrastructure/users/unitsOfWork/PrismaUserDeletionUnitOfWork.ts`):

1. Load the user; throw `UserNotFoundError` (404) if missing.
2. Capture `email` and `name` **before** deleting (the confirmation email needs a recipient).
3. Hard delete the `User` row. Everything that belongs to the user is removed by the database:
   `UserInterest`, `Submission` (as author), `Favorite`, `ReviewUsefulVote`, `Device`, `Notification`, `ReputationEvent`, `ModerationVote`, `UserBlock` (as blocker or blocked) and `ReviewReport` (as reporter) cascade;
   `Submission.reviewedById` is set to null for submissions the user moderated. **Reviews are deleted** with the
   account (`Review.userId` is `ON DELETE CASCADE`; their photos and "útil" votes cascade, their uploads go to the orphan
   cleanup), as the app's `anonymizeOnDelete` rule says: published plans stay as "Anónimo", reviews and pending plans go.
   `Place.authorId` / `Event.authorId` and `Verification.userId` / `Report.userId` are `SET NULL` (the plans,
   verifications and reports stay; #39).

It returns `AccountDeletionResult` `{ email, name }`.

### Best-effort side effects — after the commit

`AccountDeletionExternalCleanup` runs AFTER the transaction commits. Each step has its own
`try/catch` (and the controller wraps the call again), so a provider outage never returns 5xx and
never reverts the deletion:

1. **Apple Sign In token revocation** (App Review 5.1.1(v)) via
   `AppleOAuthProvider.revokeToken(appleAuthCode)`, only when the client sent the code. Requires
   `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY`; when they are unset it
   skips with one `console.warn`. `GoogleOAuthProvider.revokeToken` is a logged no-op because the
   server never stores Google tokens.
2. **Confirmation email** via `AccountDeletionEmailSender` (HTML + plain text, es-CR) to the
   pre-deletion address. A Resend outage is logged, not surfaced.

The controller logs only the `userId`, never the email or the Apple code. Admin deletion
(`DELETE /api/v1/users/:id`, see "Admin user management") reuses the same service and cleanup, without
an Apple code.

The Apple env vars do not use `required()`: a deployment without them still boots, and only the
Apple token revocation is skipped.

### How a reviewer reproduces it

Log in through the test-login route (see "Test login"), since reviewers cannot use Google/Apple
OAuth as themselves, then send `POST /api/v1/me`. A later `GET /api/v1/me` with the same token
returns 404.

## Key Quirks

- Express **5.x** (not 4) — response methods may differ from 4.x patterns
- Some value object files have typos (e.g., `valouObject.ts`) — match existing naming when editing
- `prisma.config.ts` uses `dotenv/config` import for env loading
- All API routes mounted under `/api/v1`

## API docs (Scalar)

Outside production (`NODE_ENV !== "production"`), the server exposes:

- `GET /docs` — Scalar API reference UI (`@scalar/express-api-reference`)
- `GET /openapi.json` — the OpenAPI 3.1 document

The spec lives in `src/presentation/http/core/docs/openapi.ts`. Request bodies are generated from the
route's Zod validator via `z.toJSONSchema`; response schemas are hand-written to mirror the
`*/responses` interfaces. **When adding or changing a route, update this file too.**

## Authorization (roles)

`requireRole(...roles)` (`src/presentation/http/auth/middlewares/requireRole.ts`) goes **after** `jwtAuth`:

```ts
router.get("/", jwtAuth, requireRole("ADMIN"), asyncHandler(controller.list.bind(controller)));
```

- The role is never taken from the JWT or the client. The user is loaded from the DB
  (`userService.find`) on every request, so role changes and soft-deletes apply immediately.
- No `req.user` or user missing / `deletedAt` set → **401**; role not in the list → **403**
  (`UnauthorizedError` / `ForbiddenError`, formatted by `errorHandler`). On success
  `req.user.role` is populated. `requireRole()` with no roles throws at route definition time.
- **Roles vs. levels**: `MODERATOR` / `ADMIN` are team roles, given only by an admin (`PATCH /users/:id/role`), for the
  editorial routes (content CRUD, sources, galleries, queues, direct decisions, MCP). The app's "moderators" are community
  users of reputation level 3+, who vote through `/moderation` (see "Community moderation"). Team roles vote there too, at
  least as level 3.
- In controllers read the authenticated user with `getAuthUser(req)`
  (`src/presentation/http/auth/utils/getAuthUser.ts`); never `@ts-expect-error` on `req.user`.
  `req.user` is typed through the `Express.User` augmentation in `src/types/express.d.ts`.

## Pagination & errors

- `validateSchema(schema, source = "body")` accepts `"body" | "query" | "params"`. The parsed
  output (defaults, coercions) is stored in `req.validated[source]` (Express 5's `req.query` is
  read-only); read it with `getValidated<T>(req, "query")`. Invalid input → 400 `{ message }`.
- `createPaginationQuerySchema(["name", "createdAt"] as const)`
  (`src/presentation/http/core/validators/pagination.ts`) validates `page` (default 1), `pageSize`
  (default 20, max 100) and `sort` (`field` asc / `-field` desc, whitelisted). Add filters with
  `.extend()`. `toPaginationParams(query)` gives the domain `PaginationParams`.
  `uuidParamSchema` / `intIdParamSchema` (and `uuidParam(name)` / `intParam(name)`) validate path params.
- Repositories take `PaginationParams` and return `PaginatedResult<Entity>`
  (`src/domain/core/pagination/Pagination.ts`). In Prisma repositories use `paginate(...)` or
  `toPrismaPage(...)` from `src/infrastructure/core/repositories/prismaPagination.ts`.
- Controllers respond with `toPaginatedResponse(result, mapItem)` →
  `{ data, page, pageSize, total }`.
- `errorHandler` maps Prisma errors via `mapPrismaError`: `P2002` → 409, `P2003` → 409,
  `P2025` → 404. Repositories wrap Prisma errors in `DatabaseError` / `DatabaseInsertError`:
  **always pass the original error as the second argument (`cause`)** so the mapping still works.
- MariaDB error **1020** "Record has changed since last read" → **409** ("modified by another request,
  try again"). With MariaDB 11's `innodb_snapshot_isolation`, concurrent updates of the same row (e.g.
  two `PUT`s on one category) make all but one fail with it; Prisma does not give it a P-code, it arrives
  as a `DriverAdapterError` whose `cause` is `{ kind: "mysql", code: 1020 }`. This is the generic
  fallback. Where a concurrent request must succeed rather than retry, avoid the read-then-write
  instead: lock the row first (`SELECT ... FOR UPDATE`, submission approval) or use a single statement
  (`INSERT ... ON DUPLICATE KEY UPDATE`).
- OpenAPI has reusable `components.parameters` (`Page`, `PageSize`, `Sort`, `UuidId`, `IntId`),
  `components.responses` (`BadRequest`, `Unauthorized`, `Forbidden`, `NotFound`, `Conflict`,
  `UnprocessableEntity`) and
  the `paginationParams` / `paginated(ref)` helpers exported from `openapi.ts`.

## Categories

`/api/v1/categories`: `GET /` (paginated, sort `id`/`name`, optional `search`) and `GET /:id` are
public; `POST`, `PUT /:id`, `DELETE /:id` require `jwtAuth` + `requireRole("ADMIN")`. Names are
trimmed, 1–100 chars, unique (409 `CategoryAlreadyExistsError`; a P2002 race also maps to 409).
Delete returns 409 `CategoryInUseError` while any `Place` or `Event` references the category;
`UserInterest` rows cascade at DB level so they never block it. `ICategoryRepository.findByIds`
and `CategoryResponse` / `CategoryDtoMapper` are meant to be reused by other modules (user interests).

## Provinces

`/api/v1/provinces` (module `geography`: `src/{domain,application,infrastructure}/geography/`,
`src/presentation/http/geography/`): `GET /` (paginated, sort `id`/`name`, default `id` asc, optional
`include=cantons`) and `GET /:id` are public; `POST`, `PUT /:id`, `DELETE /:id` require `jwtAuth` +
`requireRole("ADMIN")`.

- **Id** is the INEC province code, always sent by the client in `POST { id, name }` (never generated) and
  immutable (`PUT` only takes `{ name }`). Duplicate id or name → 409 `ProvinceAlreadyExistsError`; a P2002
  race also maps to 409. Names are trimmed, 1-191 chars; uniqueness follows the `utf8mb4_unicode_ci`
  collation, so it is case- and accent-insensitive ("san jose" clashes with "San José").
- **Delete** returns 409 `ProvinceInUseError` while the province has cantons (`Canton.provinceId` is
  `ON DELETE RESTRICT`).
- **`include=cantons`** nests `cantons: { id, name }[]` (ordered by id) in each list item through the
  `ProvinceListItem` read model; without it the field is omitted. `CantonSummary` is meant to be reused by
  the canton module (#8).
- **Caching**: successful `GET`s send `Cache-Control: public, max-age=3600` via `setPublicCache(res)`
  (`src/presentation/http/core/utils/cacheControl.ts`), called right before responding so errors are never
  cached. Reuse it for other public reference data.
- **Seed caveat**: the seed upserts provinces by id with `update: { name }`, so a rename made through the API
  is reverted on the next deploy unless `seed/data/geography.ts` is changed too. Provinces created through
  the API survive (the seed never deletes), but the seed's own validation only covers the data files.

## Cantons

Same `geography` module as provinces. `GET /api/v1/provinces/:provinceId/cantons` (`provinceCantonsRouter`,
`Router({ mergeParams: true })`, mounted **before** `/provinces`; paginated, sort `id`/`name`, default `id` asc)
and `GET /api/v1/cantons/:id` are public and cacheable (`setPublicCache`); `POST /cantons`, `PUT /cantons/:id`
and `DELETE /cantons/:id` require `jwtAuth` + `requireRole("ADMIN")`. Responses are `{ id, provinceId, name }`.

- **Id** is the INEC canton code, always sent by the client in `POST { id, provinceId, name }`, and must be
  `provinceId * 100 + cantonNumber` with cantonNumber 1-99 (`assertCantonIdMatchesProvince`, checked by the
  `Canton` entity → 400 `DataException`; Zod only checks the types, so the rule lives in one place). The id
  encodes the province, so both are immutable: `PUT` only takes `{ name }` (other keys are stripped).
- **Province**: unknown `provinceId` in the POST body → 422 `InvalidProvinceError`; unknown `provinceId` in the
  list URL → 404 `ProvinceNotFoundError` (not an empty list).
- **Uniqueness**: duplicate id or duplicate name within the same province → 409 `CantonAlreadyExistsError`
  (`withId()` / `withName()`); same collation as provinces (case- and accent-insensitive); a P2002 race also
  maps to 409. The same name is allowed in different provinces.
- **Delete** returns 409 `CantonInUseError` while any `Place` references the canton (`Place.cantonId` is
  `ON DELETE RESTRICT`).
- **Seed caveat**: same as provinces. The seed upserts cantons by id with `update: { name, provinceId }`, so a
  rename made through the API is reverted on the next deploy unless `seed/data/geography.ts` is changed too.
  Cantons created through the API survive; the seed's "84 cantons" check only covers the data file.

## Sources

`/api/v1/sources`: `GET /` (paginated, sort `name`/`type`/`lastCrawledAt`, optional `type` enum filter and
`search` substring on name) and `GET /:id` require `jwtAuth` + `requireRole("MODERATOR", "ADMIN")`; `POST`,
`PUT /:id` (full replace) and `DELETE /:id` require `jwtAuth` + `requireRole("ADMIN")`. Ids are UUIDs
(Prisma default). Name is trimmed, 1-191 chars; `url` is optional, must be http(s) and at most 2048 chars;
`type` is `CRAWLER | COMMUNITY | TEAM`. `lastCrawledAt` is not accepted on create and is only changed via
`PUT` by admins (omitted keeps the current value, `null` clears it) or by `SourceService.markCrawled(id, at)`
for future crawler jobs. Delete returns 409 `SourceInUseError` while any `Place` or `Event` references the
source; unknown ids give 404 `SourceNotFoundError`.

## Places

`/api/v1/places`: `GET /` (paginated, sort `name`/`createdAt`/`updatedAt`, default `name`) and `GET /:id` are public
with **optional auth** (`optionalJwtAuth`, `src/presentation/http/auth/middlewares/optionalJwtAuth.ts`: no/invalid/expired
token or missing/soft-deleted user continues anonymously, never 401; a valid one loads the user from the DB and sets
`req.user.role`). `POST /`, `PUT /:id` (full replace) and `PATCH /:id/status` (`{ status }`) require `jwtAuth` +
`requireRole("MODERATOR", "ADMIN")`; `DELETE /:id` requires `requireRole("ADMIN")`. Ids are UUIDs.

- **Visibility**: the controller treats MODERATOR/ADMIN as privileged and passes the service a plain
  `statuses?: ContentStatus[]`. Anonymous/regular users: list forced to `PUBLISHED` (`status` query ignored) and
  `GET /:id` of a non-PUBLISHED place is 404 `PlaceNotFoundError`, **except for its author** (`viewerId` option;
  see "Verifications & reports"). Privileged: optional `status` filter (all statuses when omitted) and `GET /:id`
  returns any status.
- **List filters** (all optional): `cantonId`, `provinceId` (via canton), `categoryId`, `targetAudience`, `status`
  (privileged only), `q` (substring on name/description/address, max 100). Geo: bbox `minLat,minLng,maxLat,maxLng`
  (all four, min <= max) **or** radius `lat,lng,radiusKm` (all three, 0 < radiusKm <= 500); mixing them is 400. Radius
  runs a parameterized `$queryRaw` in `PrismaPlaceRepository` (bbox prefilter + Haversine, 6371 km) that returns ids,
  then `id IN (...)` is added to the Prisma `where` so pagination/count stay correct. No antimeridian wrap-around.
- **Detail** (`PlaceDetail` read model from `IPlaceRepository.findDetail`): photos ordered by `position`,
  `averageRating` (2 decimals, `null` if none), `reviewCount` and `ratingDistribution` (count per star, index 0 = 1
  star), all over PUBLISHED reviews only (`publishedRatingSummary`, `infrastructure/reviews/repositories/ratingSummary.ts`).
- **Body**: `cantonId`, `categoryId`, `sourceId?` (uuid|null), `name` (1-191), `description?` (<=5000), `latitude`
  (-90..90), `longitude` (-180..180), `address?` (<=191), `openingHours?`, `targetAudience?` (default `EVERYONE`).
  Lat/lng are validated in Zod and in the `Coordinates` value object; Prisma `Decimal` <-> `number` in the mapper.
  Status is not in POST/PUT: new places are `PENDING`, PUT keeps the current status.
- **openingHours**: object keyed `monday`..`sunday` (all optional, unknown keys rejected), each an array (max 6) of
  `{ open: "HH:MM", close: "HH:MM" }` (24h, `open < close`, no overlaps within a day, touching is allowed); `[]` = closed
  that day. Zod schema in `validators/openingHours.ts`, re-validated by the `OpeningHours` value object; stored as JSON.
- **422 rules**: unknown `cantonId`/`categoryId`/`sourceId` give `InvalidCantonError` / `InvalidCategoryError` /
  `InvalidSourceError` on create and update. The canton is checked with
  `ICantonRepository.find` (same as categories), also for submissions, where approval re-checks it inside its transaction
  through `ISubmissionApprovalContext.getCantonRepository()`.
- **verifiedAt**: `Place.changeStatus(status, now)` sets `verifiedAt = now` whenever the place transitions to
  `PUBLISHED` (an already-PUBLISHED place keeps its `verifiedAt`); other statuses leave it untouched.
- **isFavorite**: `GET /:id` adds `isFavorite: boolean` when the caller is authenticated (see Favorites) and omits it for anonymous callers; the list endpoint is unchanged.
- **Card stats** (lists only: `GET /places`, `GET /events`, `/me/favorites` and the MCP list/search tools): every item adds
  `averageRating` (2 decimals, `null` without reviews) and `reviewCount` over PUBLISHED reviews, and `coverPhotoUrl` (first gallery
  photo by `position` then `id`, `null` without photos). Read models `PlaceCard` / `EventCard` (`domain/core/plans/PlanStats.ts`); the
  repositories load the cover with `COVER_PHOTO_INCLUDE` and the ratings with ONE grouped query per page (`publishedRatingsFor`,
  `infrastructure/core/repositories/planStats.ts`), never one per item. Mapped by `toCardResponse`; the detail keeps its own fields.
- **Community fields**: every response has `hiddenReason` and `authorName`; `GET /:id` adds `lastVerifiedAt`, `verificationCount`,
  `myVerifiedToday` and, for authenticated callers, `isMine` (see "Verifications & reports").
- **authorName** (#40, places and events, also in lists, favorites and MCP): "Ana M." (first name + first surname initial, same
  privacy level as reviews) when `authorId` is set; "Anónimo" when there is no author but the source is the community one
  (`COMMUNITY_SOURCE_ID`: deleted account, or approved before #39); `null` otherwise (team content). Resolved by `planAuthorName`
  (`domain/community/valueObjects/planAuthor.valueObject.ts`) from the names loaded with `PLAN_AUTHOR_INCLUDE`
  (`infrastructure/core/repositories/planAuthor.ts`, only `name`/`surnames`): add that include to every Place/Event read that
  reaches a response, or the name comes out `null`.
- **Photos**: `GET /:id` embeds the gallery (`photos`, ordered by `position`); managed through the Photos endpoints.
- **Delete** is a plain `place.delete`: photos, favorites and reviews cascade at DB level and events keep existing with
  `placeId = null` (SET NULL). Category/source deletes still return 409 while any place references them.

## Price, audiences & accessibility (places and events)

The app's core rule is "plans that are free or cost up to ₡5.000". `Place` and `Event` share four fields, validated by
the `PlanConditions` value object (`src/domain/places/valueObjects/planConditions.valueObject.ts`), so HTTP, MCP and
submissions behave the same:

- `pricePerPerson`: integer colones, `0` = free, `null`/omitted = unknown (every row created before this existed).
  Negative / non-integer → 400; **above 5000 → 422 `PriceAboveLimitError`** (a `DomainError`, so also on `PUT`,
  `POST /me/submissions` and MCP `create_*`). Responses add the derived `priceTier` (`gratis` 0, `hasta2500` 1-2500,
  `hasta5000` 2501-5000, `null` when unknown).
- `freeFor`: subset of `estudiantes | ciudadanosOro`, groups that enter free even when the price is > 0 (default `[]`).
- `audiences`: non-empty subset of `todo | familias | estudiantes | ciudadanosOro` (default `["todo"]`). The old
  single-value `targetAudience` is kept unchanged for older clients; the two are independent.
- `wheelchair`: boolean (default `false`).

Values are the app's own strings (`src/domain/types.ts` in mi-vueltica-app). Stored as one column per flag
(`pricePerPerson`, `freeForStudents`, `freeForSeniors`, `audienceEveryone/Families/Students/Seniors`,
`wheelchairAccessible`), mapped and filtered by `src/infrastructure/core/repositories/planConditions.ts`. The migration
backfilled `targetAudience` SENIORS → `ciudadanosOro` and CHILDREN → `familias`. Like every editable field, `PUT` is a full
replace: omitted price/audience fields go back to their defaults.

List filters on `GET /places` and `GET /events` mirror the app's `matchesFilters`: `maxPrice` (`gratis` / `hasta2500` /
`hasta5000`; `hasta5000` also matches an unknown price, which the app shows as that tier), `students` / `seniors`
(`"true"`: in `audiences` **or** in `freeFor`), `families` (`"true"`: in `audiences`), `wheelchair` (`"true"`). Flags take
only `"true"` / `"false"` (`"false"` does not filter); anything else is 400.

## Events

`/api/v1/events`: `GET /` (paginated, sort `startsAt`/`createdAt`/`title`, default `startsAt` **asc**, tie-breaker `id`) and `GET /:id`
are public with **optional auth** (`optionalJwtAuth`). `POST /`, `PUT /:id` (full replace) and `PATCH /:id/status` (`{ status }`)
require `jwtAuth` + `requireRole("MODERATOR", "ADMIN")`; `DELETE /:id` requires `requireRole("ADMIN")`. Ids are UUIDs. Reuses the
`ContentStatus` / `TargetAudience` value objects from `domain/places`.

- **Visibility**: same as places. The controller passes `statuses?: ContentStatus[]` (`["PUBLISHED"]` for anonymous/regular users, `status`
  query ignored; all statuses or the optional `status` filter for MODERATOR/ADMIN). `GET /:id` of a non-PUBLISHED event is 404
  `EventNotFoundError` unless privileged.
- **List filters** (all optional): `from`, `to` (ISO 8601 **with offset**, `from <= to` else 400), `categoryId`, `placeId`, `cantonId`
  (the **resolved canton**: Prisma `OR` of `place.cantonId` and, for events without a place, their own `Event.cantonId`; events with neither
  never match), `targetAudience`, `status` (privileged only), `q` (substring on title/description, max 100).
  **`from` defaults to now for everyone** (applied after validation), so the list shows upcoming/ongoing events unless an earlier `from` is sent.
  Range semantics are overlap: `startsAt <= to` AND (`endsAt >= from` OR (`endsAt IS NULL` AND `startsAt >= from`)).
  **Geo** (#37): same params and rules as places (`bbox` or `radius`, shared `presentation/http/core/validators/geo.ts`), matched against the
  event's **resolved location**. Bbox is a Prisma `OR` (own point when `placeId` is null, else the place's point); radius is a `UNION` of two
  parameterized `$queryRaw` branches (own point / joined place) built with `withinRadiusSql` (`infrastructure/core/repositories/geo.ts`, also used by
  `PrismaPlaceRepository`), returning ids for `id IN (...)`. Events without any location never match a geo filter.
- **Body**: `placeId?` (uuid|null), `categoryId`, `sourceId?` (uuid|null), `title` (1-191), `description?` (<=5000), `startsAt`, `endsAt?`
  (ISO 8601 with offset; responses always use `toISOString()` UTC), `targetAudience?` (default `EVERYONE`), and the own location `latitude?`,
  `longitude?`, `address?` and own `cantonId?` (see below). Status is not in POST/PUT: new events are `PENDING`, PUT keeps the current status. There is no `verifiedAt` on events.
- **Own location** (#37): an event either has a `placeId` (its location is the place's point) **or** its own `latitude` + `longitude` (+ optional
  `address`, <=191, trimmed) for events without a fixed place, **or neither** (allowed, just not on the map). Rules (`eventLocationError` in
  `domain/events/valueObjects/eventLocation.valueObject.ts`, used by both Zod and the domain → 400): own fields together with `placeId` → 400; `latitude`
  without `longitude` (or vice versa) → 400; `address` without coordinates → 400. Blank/null fields count as absent. Stored in nullable `Event.latitude`,
  `longitude` (`Decimal(9,6)`), `address`; a PUT that sets `placeId` clears them. Reads are lenient: a row with a `placeId` ignores its own columns, so a
  hand-edited row cannot break the lists. If the place is deleted, `placeId` becomes null (SET NULL) and the event has no location.
- **Own canton** (app #9, migration `20261119120000_add_event_canton`): nullable `Event.cantonId` (FK to `Canton`, SET NULL, indexed), same rule as
  the own location: only for events **without** a place (`cantonId` with `placeId` → 400 `EVENT_CANTON_WITH_PLACE_ERROR`, in `eventLocationError`);
  independent of the coordinates (canton without a point, or a point without canton, are both allowed). Unknown canton → 422 `InvalidCantonError`
  (`EventService.ensureReferencesExist` and `ensureSubmissionReferencesExist`). A PUT that sets `placeId` clears it; reads ignore it when `placeId`
  is set. Used by the `cantonId` list filter and by the push "planes nuevos cerca" count (`PrismaNotificationSettingsRepository.countNewInProvince`:
  `place.canton.provinceId` OR own `canton.provinceId`). `CantonService.delete` still only checks places (`CantonInUseError`); deleting a canton nulls
  the events' own `cantonId`.
- **Responses** (list, detail, POST/PUT/PATCH and favorites) always carry the resolved `latitude`, `longitude`, `address` (place's point when linked,
  else own, else null), the resolved `cantonId` (place's canton when linked, else own, else null; `resolveEventCantonId`) and
  `place: PlaceSummary | null` (read model `EventListItem` = event + place + location + cantonId, built by `toEventListItem`). The
  coordinates and canton come from the place **whatever its status**; only the `place` summary is hidden (`withVisiblePlace`) from non-privileged callers when the
  place is not PUBLISHED. Clients must not send the response coordinates or `cantonId` back in a PUT when `placeId` is set (400).
- **Rules**: `endsAt >= startsAt` is enforced in Zod (400) and by the `EventSchedule` value object (`DataException`, so the service/MCP path is protected too).
  Unknown `placeId` (any status) / `cantonId` / `categoryId` / `sourceId` give 422 `InvalidPlaceError` / `InvalidCantonError` /
  `InvalidCategoryError` / `InvalidSourceError` (the last three are reused from `application/places/errors`).
- **Detail** (`EventDetail` read model, extends `EventListItem`): `place: PlaceSummary | null` (`id, name, cantonId, latitude, longitude, address, status`).
  For non-privileged callers the place is `null` when it is not PUBLISHED (`placeId` and the resolved location are still returned); done in
  `EventService.get` / `EventService.list` through the same `statuses` option. Authenticated callers also get `isFavorite` (see Favorites).
- **Photos**: events have their own gallery (same `Photo` table); `GET /:id` embeds `photos` (ordered by `position`).
- **Rating**: `GET /:id` adds `averageRating`, `reviewCount` and `ratingDistribution` over the event's PUBLISHED reviews
  (same as places; see Reviews). Lists carry the card stats (`averageRating`, `reviewCount`, `coverPhotoUrl`), as places.
- **Community fields**: same as places (`hiddenReason`, `authorName`, verification summary, `isMine`, author visibility).
- **Delete** is a plain `event.delete`; notifications, favorites, photos, reviews, verifications and reports cascade at DB level.

## Favorites

Saved places **and events** (#37; the app's "Guardados" screen). One `Favorite` table: own `id`, exactly one of `placeId` /
`eventId` (enforced by the application, `PrismaFavoriteMapper` throws on a row that breaks it; no CHECK, see Photo), unique
`(userId, placeId)` and `(userId, eventId)`, both foreign keys cascade. The migration `20261110120000_add_event_location_and_event_favorites`
is hand-written: Prisma's generated one fails on a table with rows (error 1553 on MySQL 8, duplicate empty PK on MariaDB).

- `GET /api/v1/me/favorites` (under `profileRouter`, so `jwtAuth`): paginated `{ type: "PLACE" | "EVENT", place: PlaceCardResponse | null,
  event: EventCardResponse | null, createdAt }` (the list item plus its card stats, see Places) (exactly one of `place` / `event` is set). Optional `type=PLACE|EVENT` filter (the app's tabs;
  both when omitted). Only favorites whose place/event is currently `PUBLISHED` are listed and counted; unpublishing hides a favorite
  (the row stays) and re-publishing brings it back. Past events stay listed. Event items follow the public visibility rule for their
  `place` summary (resolved coordinates kept). Sort whitelist is `createdAt` only, default **desc** (most recently saved first), tie-breaker `id`.
- `PUT` / `DELETE` on `/api/v1/places/:placeId/favorite` and `/api/v1/events/:eventId/favorite` (`jwtAuth`, 204, no body) are built by
  `createTargetFavoriteRouter(type)` (`Router({ mergeParams: true })`, mounted in `router.ts` BEFORE `/places` / `/events` so they are not
  shadowed); the controller's `target(type)` gives the handlers, as in reviews.
- **PUT is idempotent**: the place/event must exist and be `PUBLISHED`, else 404 `PlaceNotFoundError` / `EventNotFoundError`. The
  repository writes a raw `INSERT ... ON DUPLICATE KEY UPDATE id = id` (not Prisma's `upsert`, which is a read plus a write on
  MariaDB/MySQL; see Devices), so repeated/concurrent PUTs never 409/500 and keep the original `id` and `createdAt`.
- **DELETE is idempotent**: `deleteMany`, 204 whether or not the favorite existed and regardless of the target's
  status or existence (never 404, hence no `FavoriteNotFoundError`).
- **isFavorite**: `PlaceController.get` and `EventController.get` call `IFavoriteService.isFavorite(userId, { type, id })` when
  `req.user` is set and add `isFavorite` to the detail response; anonymous callers do not get the field.
- Push reminders for saved events ("Te avisamos 1 día antes") are not implemented (#44).

## Blocks

Block users (#17; App Store guideline 1.2, "Bloquear a esta persona"). One `UserBlock` table (own `id`, `blockerId`, `blockedId`, unique
pair, both foreign keys `ON DELETE CASCADE`, so deleting either account removes its blocks; see "Account deletion"). Migration
`20261115120000_add_user_blocks` only adds the table (it has not been run against a database yet: confirm it matches `schema.prisma`).

- **Block** (`jwtAuth`, 204, idempotent): `POST /places/:placeId/author/block`, `/events/:eventId/author/block` and `/reviews/:reviewId/author/block`
  (`blocks/routes/targetBlock.routes.ts`, mounted before the parent routers). The blocked person is the target's author: `Place.authorId` /
  `Event.authorId` (the submitter) or `Review.userId`. The target must exist and be `PUBLISHED` (else its own 404, so blocking never reveals who
  wrote a hidden or pending plan); no author (curated content) → 404 `BlockTargetWithoutAuthorError` (JSON body, which is how the app tells it
  from a missing route); your own content → 422 `CannotBlockYourselfError`. `BlockService.blockAuthor`; the insert is one `INSERT ... ON DUPLICATE KEY UPDATE`
  (like favorites).
- **List / unblock** (`/me/blocks`, mounted before `/me`): `GET` paginated `{ id, name, createdAt }` (`id` is the block's, `name` the blocked person's
  first name; default `-createdAt`); `DELETE /:id` → 204 and idempotent (a missing or someone else's block is ignored, never 404).
- **What a block hides, for the blocker only** (signed-in callers; anonymous requests are unchanged): places and events in lists and as 404 on the
  detail (`excludeAuthorIds` on `PlaceListFilters` / `EventListFilters` / `PlaceVisibilityOptions` / `EventVisibilityOptions`), the person's reviews in
  `GET /places|events/:id/reviews` (`excludeUserIds`; the rating summary still counts them), and their plans in `GET /me/favorites` (the favorite row
  stays). The controllers read the blocked ids once per request with `IBlockService.blockedUserIds(viewerId)` (no query without a viewer).
  **Not filtered**: the moderation queues, `GET /me/*` (your own content), photo galleries, the MCP tools, and plans without an author.
- **SQL NULL trap**: `authorId NOT IN (...)` is NULL (the row is dropped) when `authorId` is NULL, so every filter is written as
  `authorId IS NULL OR authorId NOT IN (...)` (for favorites: `place IS NULL OR place.<that>`). Do not "simplify" it into `notIn` alone.

## Reviews

Module `reviews`. A `Review` is about exactly **one Place or one Event** (`placeId` / `eventId`, enforced by the `Review`
entity, not a CHECK: MySQL error 3823, same as `Photo`), one per user and place/event (`@@unique([userId, placeId])`,
`@@unique([userId, eventId])`). Fields: `rating` 1-5, `comment?`, `wentWith?` (`familia | amigos | pareja | solo`),
`spent?` (`nada | menos2500 | entre2500y5000`; both are the app's strings, stored as the `ReviewCompanion` / `ReviewSpend`
enums and mapped in `PrismaReviewMapper`; `null` = not told), `photos` and `status`. Responses (`ReviewDetail` read model):
`{ id, placeId, eventId, rating, comment, wentWith, spent, photos: string[], usefulCount, markedUsefulByMe, status,
createdAt, author: { id, name, initials }, place: { id, name } | null, event: { id, title } | null }`. Only the author's
first name is exposed; `initials` are first name + first surname. Reviews are deleted with their author's
account (see "Account deletion"); a review without an author (only possible for a hand-edited row) would be shown as
`{ id: null, name: "Anónimo", initials: "A" }`.

- `GET /api/v1/places/:placeId/reviews` and `GET /api/v1/events/:eventId/reviews` (`createTargetReviewsRouter(type)`,
  `Router({ mergeParams: true })`, mounted **before** `/places` / `/events`): public with `optionalJwtAuth`. PUBLISHED
  reviews **plus the caller's own PENDING review** (the app shows it right after writing; `ReviewListFilters.includePendingOf`).
  404 `PlaceNotFoundError` / `EventNotFoundError` if the target is missing or not PUBLISHED, unless MODERATOR/ADMIN. Sort
  whitelist `createdAt`/`rating`/`usefulCount`/`photoCount` (relation counts; ties → newest first, then `id`), default
  `-createdAt`. Filters: `audience` (`familias` → went with family, `estudiantes` → friends or alone, mirroring the app's
  mock) and `withPhotos=true`. The response adds `summary: { averageRating, reviewCount, distribution }` over every
  PUBLISHED review of the target (filters ignored).
- `POST` on the same paths (`jwtAuth`) `{ rating, comment?, wentWith?, spent?, photos? }` → 201, created `PENDING`. The
  target must be PUBLISHED (else 404). Duplicate → 409 `ReviewAlreadyExistsError` (pre-check; a concurrent duplicate hits
  the unique index, P2002 → 409).
- **Photos**: up to `REVIEW_MAX_PHOTOS` (5) URLs from `POST /uploads`, each one of the author's own uploads
  (`IUploadService.resolveOwnUploads`, else 422 `InvalidUploadError`), stored canonically in `ReviewPhoto` (`position`
  = order sent). `ReviewPhoto` keeps the uploads alive for the orphan cleanup and cascades with the review.
- `GET /api/v1/me/reviews` (in `profileRouter`): the caller's reviews in any status, default `-createdAt`.
- `PUT /api/v1/reviews/:id` (`jwtAuth`): author only (403 `ForbiddenError` otherwise), full replace: omitted
  comment/wentWith/spent are cleared and `photos` replaces the gallery (nested `deleteMany` + `create` in one update).
  `Review.edit` sends it back to `PENDING`; its place/event must still be PUBLISHED (else 404).
- `DELETE /api/v1/reviews/:id`: author, MODERATOR or ADMIN (403 otherwise) → 204; 404 `ReviewNotFoundError`. The route
  uses `requireRole(...USER_ROLES)` only to load the caller's role from the DB; the service decides owner vs. moderator.
- `GET /api/v1/reviews` (MODERATOR, ADMIN): queue, `status` defaults to `PENDING`, optional `placeId` / `eventId`, default
  `createdAt` asc. `PATCH /api/v1/reviews/:id/status` `{ status }` (MODERATOR, ADMIN).
- **"Útil" votes**: `POST /api/v1/reviews/:id/useful` and `DELETE /api/v1/reviews/:id/useful` (`jwtAuth`), both
  idempotent and answering 200 with the review (`usefulCount`, `markedUsefulByMe`). `ReviewUsefulVote` has the primary
  key `(reviewId, userId)`; the vote is a raw `INSERT ... ON DUPLICATE KEY UPDATE` (not Prisma `upsert`, not `INSERT
  IGNORE`; see Devices). Only PUBLISHED reviews (404 otherwise) and never your own (403). `markedUsefulByMe` is false for
  anonymous callers. Each vote gives the review's author +1 reputation and undoing it takes the point back (see Reputation);
  vote and point are written in one transaction (`PrismaReviewVoteUnitOfWork`).
- **Reports** (#16): `POST /api/v1/reviews/:id/reports` (`jwtAuth`, signed-in only) `{ reason: inapropiado|spam|otro,
  details? (<=1000) }` → 201 `{ hidden }`. One per user and review (`ReviewReport`, `@@unique([reviewId, userId])`), also
  after a decision: a second one → 409 `ReviewReportAlreadyExistsError`. 403 on your own review, 404 unless PUBLISHED.
  `REVIEW_REPORTS_TO_HIDE` (3) unresolved reports of any reason send the review back to **PENDING** (off the public lists and
  the rating, into `GET /reviews`); the moderator's `PATCH /reviews/:id/status` resolves them (`resolvedAt`), so publishing
  it again does not re-hide it until three new people report it. Lock, insert, count and hide run in one transaction after
  `SELECT ... FOR UPDATE` on the review (`PrismaReviewReportUnitOfWork`). Same rate limit as plan reports (10 / 15 min per
  user). Reports cascade with the review and with the reporter's account. The queue does not say why a review is PENDING
  (new, edited or reported) yet.
- **Rules**: `rating` integer 1-5 and `comment` <= 2000 chars (trimmed, blank → null) are checked in Zod
  (`validators/reviewBody.ts`) **and** by the `Rating` / `ReviewComment` value objects; `wentWith` / `spent` / `photos`
  by `reviewExperience.valueObject.ts` / `reviewPhotos.valueObject.ts`. Ratings (`averageRating`, `reviewCount`,
  `ratingDistribution`) only count PUBLISHED reviews. Reviews cascade when the place or event is deleted; votes cascade
  with the review or the voter.

## Verifications & reports (community)

Module `community` (#39): screens 09 / 09b of the app, the community's way to keep prices honest. Values are the app's
strings (`StillHappening`, `PricePaid`, `ReportReason` in mi-vueltica-app), stored as uppercase enums and mapped in
`infrastructure/community/mappers/communityEnums.ts`. The rules are ports of the app's `src/domain/rules.ts`
(`domain/community/rules/`).

- **Who**: signed-in users (`optionalJwtAuth`, `PersonKey.forUser` → `user:<id>`) or guests with the `X-Device-Id` header
  (8-128 chars `[A-Za-z0-9._:-]`, `device:<id>`); neither → 400 (`presentation/http/community/utils/person.ts`). The
  `personKey` is stored, never shown. CORS lists `X-Device-Id` in `allowedHeaders` (`presentation/http/app.ts`); a new custom
  request header must be added there too or browsers reject the preflight. Guests cannot attach a `photo` (401: uploads need an account); a user's photo must be
  their own upload (422). Rate limits per user or IP: verifications 30 / 15 min, reports 10 / 15 min (`communityLimits.ts`).
  A guest can mint device ids, so these limits are the only brake on fake guest reports.
- **Verify** `POST /places/:placeId/verifications` (and `/events/:eventId/verifications`) `{ stillHappening: si|no|nose,
  pricePaid?: gratis|menos2500|entre2500y5000|mas5000, scheduleCorrect?, correctedTime? (<=100), photo? }` → 200
  `{ queued: false, points, hidden }` (`points` is 2 the first time a signed-in person verifies the plan, else 0; see
  Reputation). One row per person and plan
  (`@@unique([placeId, personKey])` / `[eventId, personKey]`): a newer answer replaces the previous one. `si` sets
  `Place.verifiedAt = now`. **Outcome** (`outcomeOfVerifications`) over the rows with `consumedAt IS NULL`: 3 × `no` →
  hide "Ya no existe"; 3 × `mas5000` → hide "Cuesta más de ₡5.000"; 3 × another tier → `pricePerPerson` = current price if
  already in that tier, else the tier's max (0 / 2500 / 5000, `priceForTier`). The rows that produced an outcome get
  `consumedAt` (like the app clearing them) but still count in `verificationCount`. **Price answers only count from
  reputation level 2** (`countsPrice` in `reputationRules.ts`; guests' and level-1 prices are stored and ignored) and
  **level 4+ verifications count double** (`verificationWeight`), both read from the verifier's current points.
- **Report** `POST /places/:placeId/reports` (and events) `{ reason: cerro|noGratis|masDe5000|horario|inapropiado|spam|otro,
  details? (<=1000), photo? }` → 201 (`Report` + `hidden`, never the reporter). One per person and plan, also after a
  decision: a second one → 409 `ReportAlreadyExistsError`. 3 unresolved reports with the same reason (`reportsHide`) hide
  the plan "En revisión por reportes" with `reportedAt = now`.
- **Moderation** (MODERATOR, ADMIN; a `hide` decision costs the plan's author 5 points, see Reputation): `GET /reports` — one item per plan with unresolved reports, ordered `needsReview`
  (hidden by reports > 72 h, `needsReview`) first, then hidden ones, then oldest report (raw grouped SQL in
  `PrismaReportRepository.queue`). `POST /places/:placeId/reports/decision` (and events) `{ decision: keep|hide }`:
  `keep` → PUBLISHED and clears `hiddenReason` / `reportedAt`; `hide` → ARCHIVED "Ocultada por moderación"; both set
  `resolvedAt` on the pending reports. No pending reports → 409 `NoPendingReportsError`. Community voters decide the
  same way through `/moderation` (`applyDecision` is shared); any decision clears that round's votes.
- **Only PUBLISHED plans** can be verified or reported (404 otherwise). Every write runs in
  `PrismaCommunityUnitOfWork` after `SELECT ... FOR UPDATE` on the Place/Event row (`PrismaPlanStateRepository.lock`),
  so concurrent answers are applied one at a time and an outcome is never missed or applied twice (tested with
  `innodb_snapshot_isolation=ON`).
- **Hidden = ARCHIVED + `hiddenReason`** (Place/Event columns, exposed in every place/event response). Public lists only
  show PUBLISHED, so hidden plans disappear (favorites and notifications follow, as they filter on PUBLISHED). Their
  **author** still gets `GET /places/:id` / `GET /events/:id` (`viewerId` option in `PlaceService.get` / `EventService.get`)
  with the reason. `authorId` is set when a submission is approved (the submitter; null for team content and for plans
  created before #39). Leaving ARCHIVED by any route (e.g. `PATCH /:id/status` to PUBLISHED) clears `hiddenReason` and
  `reportedAt` (`PlanCommunity.afterStatusChange`).
- **Detail** (`GET /places/:id`, `GET /events/:id`): `lastVerifiedAt` (latest verification), `verificationCount` (people
  who verified), `myVerifiedToday` (the caller by token or `X-Device-Id` verified it since 00:00 Costa Rica time, UTC-6;
  a malformed header is ignored here) and `isMine` for authenticated callers.
- Verifications and reports cascade with their Place/Event; their `userId` is `SET NULL` on account deletion.

## Profile & reputation

`GET /api/v1/me` returns the user plus `interests`, `counts: { vuelticas, reviews, verifications }` (approved suggestions,
reviews in any status, plans verified; `IUserRepository.activityCounts`), `province: { id, name } | null`, `createdAt`,
`points` and `level`. Every `UserResponse` (login responses, `GET /auth/me`, `PUT /me`, admin users) carries the last four
too, all read from the `User` row (no extra queries). `PUT /me` accepts `provinceId` (the default map region): omitted
keeps it, `null` clears it, an unknown id is 422 `InvalidProvinceError`. `User.provinceId` is `ON DELETE SET NULL`.

**Reputation** (#42, module `reputation`): the single config is `src/domain/reputation/reputationRules.ts` (the app's
PLAN §8 values, confirmed by product): levels N1 0, N2 50, N3 120, N4 200, N5 400; points `published` +10,
`rejected` −10, `verified` +2, `reviewUseful` +1, `reported` −5, `moderationVote` +1, `minorityModerator` −2
(the last two by community moderation); floor 0. Perks: N2 price answers count, N3 community moderation, N4 verifications
count double, N5 moderation votes count double. Role and level stay independent: a MODERATOR's `level` is still its
points' level, it only votes as at least N3 (`moderatorLevel`), and a level-3 user gets no team routes.

- **Storage**: ledger `ReputationEvent` (`kind`, `delta`, unique `causeKey`) plus the cached total `User.reputationPoints`.
  Only `ReputationLedger` (`application/reputation/services/ReputationLedger.ts`) writes them, always inside the
  transaction of what caused the change: approve / reject (approval unit of work), verification and `hide` decision
  (`PrismaCommunityUnitOfWork`), "útil" vote and its undo (`PrismaReviewVoteUnitOfWork`), moderation votes and their
  outcome (same units of work as approval and reports). `PrismaUserMapper.toUpdateData`
  never writes the points.
- **Idempotent**: the `causeKey` (`reputationCause` in `domain/reputation/entities/ReputationEvent.ts`) is unique per cause:
  one per submission decision, one per person and plan verified (answering again gives nothing), one per voter and review
  (deleted on undo, so voting again gives the point back), one per `hide` decision. Repeated or concurrent requests never
  award twice (tested with 10 concurrent requests on MariaDB 11 and MySQL 8.4).
- **Floor**: `delta` stores what was applied (`appliedDelta`: with 3 points a −10 stores −3), so the ledger adds up to the
  total. Exception: undoing a vote when the author is already at 0 leaves the total at 0.
- **Locking** (read before changing it): `ReputationLedger` locks the user row (`SELECT ... FOR UPDATE`). Lock the plan /
  submission first, then the users (two users in id order), and do it **before the transaction's first plain read and
  before inserting rows that reference the user**. Otherwise concurrent requests failed: a foreign key check takes a
  shared lock on the user and two transactions upgrading it deadlock (1213), and MariaDB's snapshot isolation fails a lock
  taken after a plain read with 1020. That is why `PlanStateRepository.lock` reads the state with the locking query itself
  and `ISubmissionRepository.lockAuthor` exists.
- `GET /api/v1/me/reputation` (`profileRouter`): `{ points, level, nextLevel, pointsToNext, progress, perks, recent }`,
  `recent` = the latest 20 `{ kind, delta, createdAt }` (newest first); `nextLevel` null and `progress` 1 at N5.
- The migration backfilled the positive points earned before #42 (approved submissions, verifications by signed-in users,
  "útil" votes); penalties count from the deploy.

## Community moderation

Module `moderation` (#43): the app's screen 20. Voting is the normal path; the team's direct routes (`POST
/submissions/:id/approve|reject`, `POST /places/:id/reports/decision`) stay for MODERATOR / ADMIN as the emergency path.
Rules are ports of the app's `rules.ts` in `domain/moderation/moderationRules.ts`.

- **Routes** (`moderationRouter`, `jwtAuth` + `requireRole(...USER_ROLES)` only to load the role): `GET /moderation/queue`,
  `POST` / `DELETE /moderation/submissions/:id/vote`, `/moderation/places/:placeId/vote`, `/moderation/events/:eventId/vote`.
  Body `{ choice: "for" | "against" }` (strict). Votes and undos: 60 / 15 min per user (`moderationLimits.ts`).
- **Who**: `canModerate(role, points)`: level 3+, or MODERATOR / ADMIN (`moderatorLevel` = at least 3). Never on your own
  suggestion or plan (403). Below level 3 → 403 "Necesitas nivel 3 para moderar".
- **Weights and thresholds**: level 5 votes weigh 2 (stored in `ModerationVote.weight` when cast or changed). A suggestion is
  decided at 5 weighted votes, 3 if its author is level 3+ (`votesNeededForSubmission`); majority publishes or rejects, a
  tie rejects. A reported plan is decided at 3; `for` = hide, a tie keeps it.
- **Outcome**: publish = `approveLocked` (Place/Event created, author +10), reject = `rejectLocked` with `otro` + "La comunidad
  no la aprobó" (author −10), both with `reviewedById = null`; hide / keep = `applyDecision` (hide: author −5). Voters get
  +1 the first time they vote on an item (key = the vote row, so changing the choice gives nothing; undo takes it back) and
  −2 for each vote on the losing side once decided (nobody on a tie).
- **Undo** only while the item is undecided (409 after: a published suggestion already created its Place/Event). A decided
  item takes no more votes (409).
- **Votes** live in `ModerationVote` (exactly one of `submissionId` / `placeId` / `eventId`, no CHECK, unique per user and
  item). A plan's votes are deleted when its reports are decided (by vote or directly), so a later round starts empty; a
  submission's votes stay with it.
- **Queue**: `{ nuevas, reportadas, totals, total }`, at most `MODERATION_QUEUE_LIMIT` (50) per list, oldest suggestions first and
  reported plans in the `GET /reports` order, the caller's own items left out, suggestions without `userId`. Tallies come from
  one query per page (`tallies`).
- **Concurrency**: each vote locks the item (submission / plan row), then every user whose points may change (voter, author,
  existing voters, via `lockVoterIds`) in id order (`lockUsersInOrder`). Vote transactions run in **READ COMMITTED**
  (`VOTE_TRANSACTION`, `TransactionOptions`): under REPEATABLE READ the locking read of an item's votes also locks index gaps,
  and votes on two different items at once deadlocked (1213). Tested with concurrent votes on one item (decided once, one
  Place/Event) and the same voters on two items at once, on MariaDB 11 and MySQL 8.4.

## User interests

`GET /api/v1/me/interests` and `PUT /api/v1/me/interests` (under `profileRouter`, so `jwtAuth`) return
`CategoryResponse[]` ordered by name. PUT body is `{ categoryIds: number[] }` (unique, max 20, empty
clears all) and **replaces the whole set**: `PrismaUserInterestRepository.replaceForUser` runs
`deleteMany` + `createMany` in one transaction. Every id must exist (checked via
`ICategoryRepository.findByIds`) or the API answers 422 `InvalidCategoryIdsError`. `GET /me` also
includes `interests`.

## Devices

Push-notification devices of the authenticated user. `/api/v1/me/devices` (`myDevicesRouter`, mounted
**before** `/me`, whole router behind `jwtAuth`). No push delivery yet (follow-up to #17).

- `POST /` `{ platform: "ANDROID" | "IOS", pushToken }` registers the device and **always answers 200**
  (`DeviceResponse`). It is an idempotent upsert on the unique `pushToken`, written as raw
  `INSERT ... ON DUPLICATE KEY UPDATE` in `PrismaDeviceRepository`. **Not Prisma's `upsert`**: on MariaDB
  that is a read plus a write, and concurrent calls with the same token failed with P2002 (409) or error
  1020 "Record has changed since last read" (500). An existing token gets `userId` and `platform` updated, which
  **moves a token from another user to the caller** (same phone, new login). The app calls it on every
  login; `updatedAt` (`@updatedAt`) is "last registered". `pushToken` is trimmed, 1-512 chars
  (`PushToken` value object + Zod).
- `GET /` paginated, only the caller's devices; sort whitelist `updatedAt`, default **desc**, tie-breaker `id`.
- `DELETE /:id` (UUID) → 204. `deleteMany({ id, userId })`: an unknown id or another user's device is a
  404 `DeviceNotFoundError` (existence is not leaked).
- **Logout**: `POST /auth/logout` accepts an optional body `{ pushToken? }` (`LogoutSchema`; Express 5
  leaves `req.body` undefined without a body). With a token, `DeviceService.removeByPushToken` deletes it
  only if it belongs to the caller, and never fails; the response is unchanged (200 `{ message }`), so
  clients that send no body behave as before.
- Account deletion removes devices through the `Device.userId` `ON DELETE CASCADE`.

## Notifications

Log of the events each user was notified about. `/api/v1/me/notifications` (`myNotificationsRouter`, mounted
**before** `/me`, whole router behind `jwtAuth`). **No create endpoint**: rows are written only by
`NotificationService.notify`. Push delivery (FCM/APNs) and the job that matches events to user interests are
not implemented yet; that job is meant to call `notify` and send the push only when it returns `true`.

- `GET /` paginated, sort whitelist `sentAt`, default **desc**, tie-breaker `id`. Items are
  `{ id, sentAt, event: { id, title, startsAt, endsAt, placeId } }` (the full event is `GET /events/:id`).
  Only notifications whose event is currently `PUBLISHED` are listed and counted (`where: { event: { status:
  "PUBLISHED" } }`): unpublishing hides them (the row stays) and re-publishing brings them back, same as
  favorites.
- `DELETE /:id` (UUID) → 204. `deleteMany({ id, userId })`: an unknown id or another user's notification is a
  404 `NotificationNotFoundError`. Works whatever the event status.
- `notify(userId, eventId): Promise<boolean>` is idempotent thanks to `@@unique([userId, eventId])`: it is a
  plain `create`, and a P2002 on that index means "already notified" → `false` (a single INSERT, so concurrent
  calls never duplicate). **Not `createMany({ skipDuplicates })`**: that is `INSERT IGNORE`, which on MariaDB
  also turns foreign key errors into warnings, so an unknown user or event would be silently ignored instead
  of failing.
- Notifications are removed by `ON DELETE CASCADE` when the user or the event is deleted.

### Push (#10)

Sent through Expo's push service (`expo-server-sdk`; Expo delivers through FCM / APNs with the keys uploaded to
EAS) by `ExpoPushSender` to every `Device` of the user, in batches. Optional `EXPO_ACCESS_TOKEN` when "enhanced
push security" is on in the Expo project. Best effort: a push failure never fails the request or job. A token Expo
reports as `DeviceNotRegistered` (in the ticket, or in the receipt read 15 minutes later by an `unref`ed timer) is
deleted from `Device`. `PushNotifier` decides what to send:

- **Estado de mis vuelticas**: when a suggestion is decided (moderator approve / reject, or the community vote),
  after the transaction commits (`SubmissionService` `onDecided` callback). Published → `data.vuelticaId`
  (`p-<uuid>` / `e-<uuid>`, the app opens the plan); rejected → `data.screen: "mine"` (Mis vuelticas).
- **Planes nuevos cerca**: `startNearbyPlansJob` (every 6 h, first run 5 min after boot; `NEARBY_PUSH_ENABLED=false`
  turns it off) picks up to 500 users with the switch on, a province and a device whose `lastNearbyPushAt` is older
  than 7 days, counts PUBLISHED places and upcoming events (through their place, or their own `cantonId` when they have no
  place) created in that province in the
  last 7 days, marks the user and pushes only when the count is above 0 (`data.url: "/"`).
- `GET` / `PUT /me/notification-settings` `{ reminders, newNearby, myStatus }` (all booleans, all required on PUT,
  default true). `reminders` are local reminders in the app; the API only stores the switch.
- The `Notification` log above (event matching) is still not sent as a push.

## Submissions

Community suggestions of places/events that become real content once a moderator approves them. Crawlers are
expected to use this same API as regular authenticated clients (discovering it through `/openapi.json`).

- **Author side** — `/api/v1/me/submissions` (`mySubmissionsRouter`, mounted **before** `/me`, own `jwtAuth`):
  `POST /` (201), `GET /` (paginated, own only, default `-createdAt`), `GET /:id`, `PUT /:id` (edit, see below),
  `DELETE /:id` (204, only while `PENDING`, else 409). Someone else's submission is a 404 (existence is not leaked).
  Author responses do not include `reviewedById` (which moderator decided); only the moderation responses do.
- **Edit** (#40): `PUT /me/submissions/:id`, same body and validation as `POST` (400/422, photos re-checked and replaced),
  only while `PENDING` (409), the `type` cannot change (422 `SubmissionTypeChangeError`). Runs in the approval unit of work
  (READ COMMITTED, same lock order as a vote: submission, then the voters by id) after `findForUpdate`, so an edit and a
  concurrent approve/reject/vote are applied one after the other; `updatePendingOwned` is the second guard. **An edit clears
  the submission's community votes** (and the +1 each voter earned), because they were cast on the previous text; the
  community votes again on the new one. Its own per-user limiter with the creation budget.
- **Moderation** — `/api/v1/submissions` (`jwtAuth` + `requireRole("MODERATOR", "ADMIN")` on the whole router):
  `GET /` (queue: `status` defaults to `PENDING`, optional `type`, default order `createdAt` asc), `GET /:id`,
  `POST /:id/approve` (200 `{ submission, created: { type, id } }`), `POST /:id/reject` (`{ reason, note? }`, see below).
  Approve/reject only from `PENDING`, else 409 `SubmissionNotPendingError`.
- **Rejection reasons** (#40): `reason` is a code from `REJECTION_REASONS`
  (`domain/submissions/valueObjects/rejectionReason.valueObject.ts`, shared with the app): `duplicado`, `masDe5000`,
  `eventoPasado`, `datosIncompletos`, `ubicacionIncorrecta`, `noEsPublico`, `inapropiado`, `spam`, `otro`. `otro` requires
  `note` (400); the note (1-1000) is optional otherwise and stored in `reviewNote`. Stored in `Submission.rejectionReason`
  (uppercase enum, mapped in `infrastructure/submissions/mappers/submissionEnums.ts`). Responses add `rejectionReason` and
  `rejectionMessage` (the code's text from `REJECTION_REASON_LABELS`, or the note for `otro`). `reason` must be one of
  the codes (any other text is a 400; the free-text compatibility was removed in app issue #9, the app sends codes). Rejections from before #40 were backfilled to `OTHER`.
- **Created plan** (#40): approving stores the new Place/Event in `Submission.createdPlaceId` / `createdEventId` (exactly one,
  FK `SET NULL`), exposed as `created: { type, id } | null` in every submission response (author and moderation), so the
  author can open it. Approvals from before #40 stay `null`.
- **Body** `{ type: "PLACE" | "EVENT", data }`: a Zod discriminated union (`validators/createSubmission.ts`, rendered
  as `oneOf`). `data` is the `POST /places` or `POST /events` body **without `sourceId`**; unknown keys (`sourceId`,
  `aiScore`, `aiReason`, `status`, ...) are stripped. The event variant reuses `CreateEventBaseSchema` +
  `endsAtNotBeforeStartsAt` + `eventLocationRule` (Zod 4 forbids `.omit()` on refined objects), so it also takes the event's own
  `latitude` / `longitude` / `address` (#37) and own `cantonId` (app #9); they are stored flat in the JSON and become the event's location on approval. The domain re-validates the payload with
  `normalizePlaceData` / `normalizeEventData` (`domain/submissions/entities/SubmissionPayload.ts`); event dates are
  stored in the JSON column as ISO strings. Unknown canton/category/place → 422 (on create and again on approve).
- **Approve** runs in one transaction (`ISubmissionApprovalUnitOfWork` / `PrismaSubmissionApprovalUnitOfWork`, same
  pattern as user deletion): lock the submission row (`findForUpdate`, `SELECT ... FOR UPDATE`), check `PENDING`,
  re-check references, create the Place/Event (repositories insert as `PENDING`, with `authorId` = the submitter), publish it through the entity
  (`place.changeStatus("PUBLISHED", now)` sets `verifiedAt`) with `sourceId = COMMUNITY_SOURCE_ID` (falls back to
  `null` with a warning if an admin deleted that source), then `markReviewed`. The row lock is required: MariaDB 11's
  `innodb_snapshot_isolation` makes a concurrent conditional `UPDATE` fail with "Record has changed since last read"
  (500) instead of matching zero rows; with the lock, concurrent approvals get a clean 409 and create nothing.
  `markReviewed` / `deletePendingOwned` still only write while the row is `PENDING` (second guard). The author gets +10
  reputation in the same transaction. **Reject** runs in the same unit of work and lock (−10 to the author), so an
  approve and a reject of the same submission never both succeed. Both share `approveLocked` / `rejectLocked` with the
  community vote (see "Community moderation"), which decides with `reviewedById = null`.
- **Photos**: `data.photos` (optional, max 5, no duplicates) holds URLs returned by `POST /uploads`. Each must be one of
  the **author's own** uploads (`UploadService.resolveOwnUploads`, else 422 `InvalidUploadError`); they are stored in
  canonical form and linked through `SubmissionUpload` so the orphan cleanup keeps them while the submission exists.
  On approval, inside the same transaction, they become the Place/Event gallery in the submitted order (`Photo` rows
  with `uploadId`). Old submissions without the key read back as `photos: []`.
- **Filters on the author list**: `GET /me/submissions` takes optional `status` and `type` with no default (all of
  them when omitted); the app asks for `status=PENDING` to draw its "Pendiente" pins. Unknown values → 400.
- **Rate limit**: `POST /me/submissions` allows `SUBMISSION_CREATE_RATE_LIMIT` (20 / 15 min,
  `src/presentation/http/submissions/submissionLimits.ts`) **per user** via `rateLimit({ keyGenerator: byUserId })`
  (in-memory, per process). Raise it if a crawler account needs more.
- `aiScore` / `aiReason` are never writable through the API and only shown in the moderation responses. They are
  filled by the **AI pre-moderation (#5)**: after `POST /me/submissions` and `PUT /me/submissions/:id` (never awaited
  by the request) `SubmissionService.aiReview` sends the name / title, description and address to OpenAI's moderation
  endpoint (`OpenAIContentModerator`, `omni-moderation-latest`, free, 8 s timeout) and adds a local spam check
  (`spamVerdict`: links, phone numbers, promo words, shouting, repeated characters; the moderation API does not look
  for ads). `aiScore` = the highest score (0-1), `aiReason` = the flagged categories. Written only while PENDING.
  **Fails open**: without `AI_MODERATION_API_KEY` (one warning) only the spam check runs; on a timeout or error the
  fields stay as they were and the suggestion reaches the human queue. Logs only the id, never the text. v1 only flags:
  nothing is auto-rejected. In the queue, `sort=-aiScore` lists the flagged first (unchecked last) and `flagged=true`
  keeps those at or above `AI_MODERATION_THRESHOLD` (default 0.5).
- Province/canton (#40, point 1): the API keeps requiring `cantonId` for PLACE suggestions; the app picks the canton
  with a selector filtered by province (`GET /provinces?include=cantons`).
- Caveat: reading a submission re-validates its stored `data` with the current Place/Event rules, so tightening
  those rules can make old submissions fail to load (400). Migrate or relax the data if that ever happens.

## Uploads & files (SeaweedFS over S3, proxied by the API)

Photos are stored in **SeaweedFS** through its **S3 gateway** (`S3FileStorage`, `@aws-sdk/client-s3`, path-style
addressing, checksums only when required) and the API is the only client of the bucket: there is no public bucket
policy and no pre-signed URL. Any S3-compatible server works by changing the `S3_*` vars (MinIO was dropped
because its community edition is no longer maintained). Module `uploads` (`src/{domain,application,infrastructure}/uploads/`,
`src/presentation/http/uploads/`).

- `POST /api/v1/uploads` (`jwtAuth`, any role): `multipart/form-data`, one file in the `file` field, max 10 MB
  (multer in memory, `uploadLimits.ts`; too large → 413, missing/other field → 400). Rate-limited per user
  (`UPLOAD_RATE_LIMIT`, 60 / 15 min). Answers 201 `{ id, url, contentType, size, width, height, createdAt }`.
- **Image processing** (`SharpImageProcessor`, sharp/libvips): the format is detected from the bytes, never the client's
  Content-Type. JPEG/PNG/WebP are accepted; HEIC/AVIF and anything else → 415 `UnsupportedImageError`. Every upload is
  re-encoded: EXIF orientation applied, **all metadata dropped (GPS!)**, scaled to max 2048 px per side, alpha flattened,
  stored as JPEG. 50 MP input limit against decompression bombs.
- **Ids are random v4 UUIDs** (`RandomUuidIDGenerator`, not the v7 `UuidIDGenerator`): the id is the capability in the
  public file URL. Object key is `uploads/<id>` (`uploadObjectKey`), so serving needs no DB lookup.
- `GET /api/v1/files/:id` (public, also HEAD): `FileController` stats the object then streams it from the storage, with
  `Cache-Control: public, max-age=31536000, immutable`, `ETag`/`Last-Modified` (304 via `req.fresh`), `nosniff` and a
  sandbox CSP. Missing → 404 `FileNotFoundError`; storage down → 503 `FileStorageError`. Files of pending submissions are
  reachable by anyone who has the (unguessable) URL.
- **URLs**: `${PUBLIC_API_URL}/api/v1/files/<id>` (`UploadService.urlFor`). That absolute URL is what gets stored in
  `Photo.url` and in submission JSON; if the public domain ever changes, rewrite them with SQL (the id is in
  `Photo.uploadId`). `uploadIdFromUrl` only looks at the path, so a URL with another host/scheme is still recognized
  and is re-written to the canonical form.
- **Boot**: `server.ts` calls `fileStorage.ensureReady()` (creates the bucket) without blocking startup.
- **Orphan cleanup**: an `Upload` stays alive while a `Photo` (`uploadId`), a `SubmissionUpload`, a `ReviewPhoto`, a
  `Verification` or a `Report` row references it.
  `startUploadCleanupJob` (`src/presentation/jobs/`, every 6 h, first run 1 min after boot, timers `unref`ed) calls
  `UploadService.cleanupOrphans`: uploads older than `UPLOAD_ORPHAN_GRACE_HOURS` with no reference are deleted, the row
  first with one conditional `DELETE ... NOT EXISTS` (a reference added meanwhile keeps it), then the object. So a
  deleted photo, a withdrawn submission, a deleted review, a deleted place/event or a deleted account all release their
  files (a deleted account also deletes its reviews, and so releases their photos).
  `Upload.userId` is `SET NULL` on account deletion.
- **New features with photos**: reuse `IUploadService.resolveOwnUploads(userId, urls)`, link the uploads (a join table
  like `SubmissionUpload`, or an `uploadId` column like `Verification` / `Report`) and add them to the cleanup's
  "referenced" checks (`PrismaUploadRepository`: both `UNREFERENCED` and the `NOT EXISTS` in `deleteIfOrphan`).
- **docker-compose**: the `seaweedfs` service (`chrislusf/seaweedfs`, `weed server -s3`, port 8333, not published) writes
  its S3 identity file at start-up from the same `S3_ACCESS_KEY` / `S3_SECRET_KEY` the API uses, so they must not
  contain quotes or backslashes (`openssl rand -base64 24` is fine). Without that config SeaweedFS's S3 gateway
  would accept anonymous requests.
- Local dev: `docker compose up seaweedfs`, or the `weed` binary: `weed server -dir=./data -s3 -s3.config=s3.json`
  with `S3_ENDPOINT=http://127.0.0.1:8333`.

## Photos (place & event galleries)

Module `photos`. One `Photo` table for both galleries: exactly one of `placeId` / `eventId` is set, enforced by the
application (`PhotoOwner`, `PrismaPhotoRepository.create`, and `PrismaPhotoMapper` throws on a row that breaks it), **not**
by a CHECK constraint: MySQL 8 refuses a CHECK on columns used by a foreign key with a referential action (error 3823),
which made the first deploy of this migration fail. Both foreign keys cascade on delete.
`uploadId` is set for files from `POST /uploads` and null for external URLs.

- `GET /api/v1/places/:placeId/photos` and `GET /api/v1/events/:eventId/photos`: public with `optionalJwtAuth`, ordered by
  `position` then `id`; 404 when the owner is missing or not PUBLISHED, unless MODERATOR/ADMIN.
- `POST .../photos` `{ url }` (MODERATOR, ADMIN) appends (`position = max + 1`): our own file URL (any host, even http in
  dev) is linked to its upload (422 `InvalidUploadError` if it does not exist); anything else must be https and <= 2048.
- `PATCH .../photos/order` `{ photoIds }` (MODERATOR, ADMIN): exactly the gallery's ids, each once, else 422
  `InvalidPhotoOrderError`; sets positions 0..n-1. `DELETE /api/v1/photos/:id` (MODERATOR, ADMIN) → 204 / 404
  `PhotoNotFoundError`; other positions are left as they are (gaps are fine).
- Appends and reorders run in `PrismaPhotoGalleryUnitOfWork` after `lockOwner` (`SELECT ... FOR UPDATE` on the Place/Event
  row), so concurrent appends never share a position. Routers are built by `createGalleryRouter(type)`
  (`Router({ mergeParams: true })`, mounted before `/places` and `/events`).

## Admin user management

`/api/v1/users` (`GET /`, `GET /:id`, `PATCH /:id/role`, `DELETE /:id`) is `jwtAuth` + `requireRole("ADMIN")`
(`AdminUsersController`, `AdminUserService`). Soft-deleted users (`deletedAt`) are excluded from list/get
(`UserNotFoundError` 404). `DELETE` reuses `AccountDeletionService` + `AccountDeletionExternalCleanup` (no Apple
code), so it has the same semantics as self-deletion. An admin cannot change their own role or delete themselves
(`SelfModificationError`, 403). Responses use `UserResponse`, which never exposes `ssoSubject`.

## MCP

`POST /mcp` (outside `/api/v1`, same Express app/port) exposes an MCP server
(`@modelcontextprotocol/sdk`) over **Streamable HTTP in stateless mode**: `McpController` builds a fresh
`McpServer` + `StreamableHTTPServerTransport` (`sessionIdGenerator: undefined`) per request and closes both
when the response ends, so there is no in-memory session state. `GET /mcp` and `DELETE /mcp` answer 405.

- **Auth**: `jwtAuth` + `requireRole("MODERATOR", "ADMIN")` — the client sends `Authorization: Bearer <jwt>`.
- **Layout**: `mcp/server/createMcpServer.ts` (`createMcpServerFactory(deps)`) is the single place where tools
  are registered; one `mcp/tools/{model}.tools.ts` per model exporting `register{Model}Tools(server, ...services)`.
  Services are injected from `container.ts` through `McpServerDependencies` (tools never import the container,
  to avoid a circular import). Tools reuse the HTTP DTO mappers (`@/presentation/http/{model}/mappers`).
- **Results**: return `toolOk(payload)` (sets `structuredContent` + a JSON text block; declare an `outputSchema`)
  and wrap handlers in `try/catch` → `toolError(error)` (`mcp/utils/toolResult.ts`): `DomainError` /
  `ApplicationError` messages go to the model with `isError: true`; anything else is logged and returned as a
  generic message. Input validation errors are produced by the SDK from the zod `inputSchema`.
- **Caller context**: `McpController.handle` reads the user with `getAuthUser(req)` (after `jwtAuth` + `requireRole`, so the role is set) and
  calls `McpServerFactory({ userId, role })`; tools that need to log who acted receive that `McpCaller` (ids only, no PII).
- **Strict input**: every tool registers `inputSchema: strictInput(shape)` (`mcp/utils/strictInput.ts` = `z.object(shape).strict()`; SDK 1.32 accepts a
  full Zod object and enforces it). An unknown argument (e.g. `status` sent to `create_event`) fails with `Unrecognized key` (`-32602`) instead of being
  dropped, and the listed JSON schema has `additionalProperties: false`. New tools must use `strictInput`; the server `instructions` say so too.
- **Output schemas** are checked by clients (ajv, `additionalProperties: false`): when a response DTO gets a field (as `hiddenReason` once did), add it to
  `placeOutput` / `eventOutput` or every call of the tool fails on the client.
- **Tools**: `list_categories` (`search?`, `page` = 1, `pageSize` = 100 max 100; sorted by name, read-only).
  `list_places` (`cantonId?`, `provinceId?`, `categoryId?`, `targetAudience?`, `status?`, `page`, `pageSize` = 20; by name, read-only) and
  `search_places` (required `query`, `categoryId?`, `cantonId?`, `status?`, paging; read-only).
  `list_events` (`from?` defaults to now, `to?`, `categoryId?`, `placeId?`, `cantonId?`, `targetAudience?`, `status?`, paging; by `startsAt` asc, `from > to`
  is an `isError`) and `search_events` (same plus required `query` on title/description; read-only); their items carry the resolved
  `latitude`/`longitude`/`address` and `place`. Every list/search item also has the card stats (`averageRating`, `reviewCount`, `coverPhotoUrl`).
  **Filter parity with REST** on those four: `maxPrice` (`gratis|hasta2500|hasta5000`), `students`, `seniors`, `families`, `wheelchair` (booleans;
  `false` or omitted = no filter, as REST `"false"`; shared in `mcp/utils/planConditions.ts`: `planFiltersInput` / `toPlanFilters`) and geo: radius
  `lat`+`lng`+`radiusKm` **or** bbox `minLat`+`minLng`+`maxLat`+`maxLng` (`mcp/utils/geo.ts`, which runs the REST `refineGeoQuery` / `toGeoFilters`, so a
  partial group, min > max or radius mixed with bbox is an `isError`). The MCP caller is privileged, so list/search include every status unless `status` is given.
  Input uses raw Zod shapes (no object-level refinements), so cross-field rules live in the handler / domain.
  `create_place` and `create_event` (same fields as the POST bodies, including the event's own `latitude`/`longitude`/`address` and own `cantonId`; created as
  `PENDING`: they are published with `set_*_status`; datetimes ISO 8601 with offset; `endsAt < startsAt`, `placeId` plus own location or own canton surface as
  `isError` via the domain value objects). `sourceId` comes from `list_sources`.
  `update_place` / `update_event` (`id` + the same fields as `create_*`): **full replace** like `PUT` (omitted optional fields are cleared or go back to their
  defaults; the description tells the model to fetch the current values first, and not to resend an event's resolved `latitude`/`longitude`/`address`/`cantonId`
  when it has a `placeId`; sending a `placeId` clears the own location and canton). Status is kept. `destructiveHint`, `idempotentHint`.
  `set_place_status` / `set_event_status` (`{ id, status }`, any `CONTENT_STATUSES`, like `PATCH /:id/status`): the way to publish what `create_*` made. Each
  change is logged with `console.info("[mcp] set_event_status", { userId, role, eventId, status })` (`set_place_status` logs `placeId`), ids only.
  `list_sources` (`type?`, `search?`, paging; by name, read-only; `SourceDtoMapper`) and `mark_source_crawled` (`{ id, at? }`, ISO 8601 with offset, default now;
  `SourceService.markCrawled`). `add_place_photo` / `add_event_photo` (`{ placeId | eventId, url }`, `IPhotoService.add`: https external <= 2048 or our own file
  URL, appended at the end, returns the `PhotoResponse`; not idempotent). Reorder and delete of photos stay REST-only.
  Source create/update/delete and the service-token auth are not exposed through MCP.
- **Try it**: `npx @modelcontextprotocol/inspector` → Streamable HTTP, `http://localhost:<PORT>/mcp`, with the
  `Authorization` header; or `claude mcp add --transport http mi-vueltica http://localhost:<PORT>/mcp --header "Authorization: Bearer <jwt>"`.
