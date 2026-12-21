import dotenv from "dotenv" ;
dotenv.config();

const SEMVER_REGEX = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

const NODE_ENV = process.env.NODE_ENV || "development";

const ENV = {
  NODE_ENV,
  PORT: process.env.PORT || 3000,
  // #4: required in production (a missing secret would sign tokens anyone can forge); a fixed default only for local dev.
  JWT_SECRET: NODE_ENV === "production" ? required("JWT_SECRET") : process.env.JWT_SECRET || "dev-only-jwt-secret",
  // #4: number of reverse proxies in front of the API (Coolify's Traefik = 1, + Cloudflare = 2). Express then takes
  // the client IP from that many X-Forwarded-For hops, so a client cannot fake its IP to dodge per-IP rate limits.
  TRUST_PROXY: (() => {
    const raw = process.env.TRUST_PROXY;
    if (raw === undefined || raw === "") return 1;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) throw new Error("TRUST_PROXY must be a non-negative integer (number of proxies)");
    return n;
  })(),
  RESEND_API_KEY: required("RESEND_API_KEY"),
  MAIL_FROM: required("MAIL_FROM"),
  // Test login for App Store / Google Play review. Deliberately NOT required(): a deployment
  // without these must still boot. The route is only mounted when TEST_LOGIN_ENABLED === "true".
  // Privacy notice version the review test login records as accepted (#7); keep it equal to the app's `PRIVACY_VERSION`.
  PRIVACY_VERSION: process.env.PRIVACY_VERSION || "2026-11-13",
  // Expo access token for push (#10), needed when "enhanced push security" is on in the Expo project. Optional.
  EXPO_ACCESS_TOKEN: process.env.EXPO_ACCESS_TOKEN || "",
  // "false" turns off the weekly "Planes nuevos cerca" job (e.g. on a second instance).
  NEARBY_PUSH_ENABLED: process.env.NEARBY_PUSH_ENABLED !== "false",
  // #5: AI pre-moderation of suggestions (OpenAI moderation endpoint). Optional: without a key only the local spam
  // check runs. Suggestions at or above the threshold count as flagged (`GET /submissions?flagged=true`).
  AI_MODERATION_API_KEY: process.env.AI_MODERATION_API_KEY || "",
  AI_MODERATION_THRESHOLD: (() => {
    const v = Number(process.env.AI_MODERATION_THRESHOLD ?? 0.5);
    if (!Number.isFinite(v) || v < 0 || v > 1) throw new Error("AI_MODERATION_THRESHOLD must be between 0 and 1");
    return v;
  })(),
  TEST_LOGIN_ENABLED: process.env.TEST_LOGIN_ENABLED === "true",
  TEST_LOGIN_EMAIL: process.env.TEST_LOGIN_EMAIL || "",
  TEST_LOGIN_PASSWORD: process.env.TEST_LOGIN_PASSWORD || "",
  // Google Sign In: id tokens are accepted when their audience is one of these client ids. Not
  // required() so a deployment without them still boots; with none set, Google login is rejected.
  // GOOGLE_WEB_CLIENT_ID is the audience of Android tokens (the app sets `webClientId`, #35).
  GOOGLE_IOS_CLIENT_ID: process.env.GOOGLE_IOS_CLIENT_ID || "",
  GOOGLE_ANDROID_CLIENT_ID: process.env.GOOGLE_ANDROID_CLIENT_ID || "",
  GOOGLE_WEB_CLIENT_ID: process.env.GOOGLE_WEB_CLIENT_ID || "",
  // Apple Sign In. Deliberately NOT required(): an existing deployment without these must
  // still boot. Used both to verify Apple id tokens at login and to revoke tokens at
  // DELETE /api/v1/me (App Review 5.1.1(v)). AppleOAuthProvider silently skips revocation
  // when these are unset.
  APPLE_CLIENT_ID: process.env.APPLE_CLIENT_ID || "",
  APPLE_TEAM_ID: process.env.APPLE_TEAM_ID || "",
  APPLE_KEY_ID: process.env.APPLE_KEY_ID || "",
  APPLE_PRIVATE_KEY: process.env.APPLE_PRIVATE_KEY || "",
  // Minimum supported frontend/app version. Required and validated as semver at boot so
  // a typo doesn't silently ship a broken version gate to clients.
  MIN_FRONTEND_VERSION: required("MIN_FRONTEND_VERSION"),
  // Error reporting (Sentry, core/config/monitoring.ts). Optional: empty turns it off.
  SENTRY_DSN: process.env.SENTRY_DSN?.trim() || "",
  // Public origin of this API (scheme + host [+ path prefix], no trailing slash). Uploaded files
  // are served at `${PUBLIC_API_URL}/api/v1/files/:id` and that absolute URL is what gets stored
  // in photo galleries. Required in production; defaults to localhost elsewhere.
  PUBLIC_API_URL: (NODE_ENV === "production"
    ? required("PUBLIC_API_URL")
    : process.env.PUBLIC_API_URL || `http://localhost:${process.env.PORT || 3000}`
  ).replace(/\/+$/, ""),
  // S3-compatible object storage for uploads (SeaweedFS's S3 gateway). The API is the only
  // client: the bucket stays private and every file is proxied through GET /api/v1/files/:id.
  S3_ENDPOINT: required("S3_ENDPOINT"),
  S3_ACCESS_KEY: required("S3_ACCESS_KEY"),
  S3_SECRET_KEY: required("S3_SECRET_KEY"),
  S3_BUCKET: process.env.S3_BUCKET || "mi-vueltica",
  S3_REGION: process.env.S3_REGION || "us-east-1",
  // Path-style URLs (`endpoint/bucket/key`), which SeaweedFS needs. Only "false" turns it off.
  S3_FORCE_PATH_STYLE: process.env.S3_FORCE_PATH_STYLE !== "false",
  // Uploads that nothing references are deleted after this many hours (default 24).
  UPLOAD_ORPHAN_GRACE_HOURS: intFromEnv("UPLOAD_ORPHAN_GRACE_HOURS", 24),
};

const TEST_LOGIN_MIN_PASSWORD_LENGTH = 16;

// Fail-fast (never fail-open): if the test-login route is enabled, its credentials must be
// present and strong enough. A deployment with TEST_LOGIN_ENABLED=true and no/weak
// credentials must not boot silently into a broken or, worse, easily-guessable review
// endpoint.
function validateTestLoginConfig(): void {
  if (!ENV.TEST_LOGIN_ENABLED) return;

  if (!ENV.TEST_LOGIN_EMAIL) {
    throw new Error("TEST_LOGIN_ENABLED is true but TEST_LOGIN_EMAIL is missing");
  }

  if (!ENV.TEST_LOGIN_PASSWORD) {
    throw new Error("TEST_LOGIN_ENABLED is true but TEST_LOGIN_PASSWORD is missing");
  }

  if (ENV.TEST_LOGIN_PASSWORD.length < TEST_LOGIN_MIN_PASSWORD_LENGTH) {
    // Never include the value itself in the message.
    throw new Error(
      `TEST_LOGIN_PASSWORD must be at least ${TEST_LOGIN_MIN_PASSWORD_LENGTH} characters long. ` +
      `Generate one with: openssl rand -base64 24`
    );
  }

  // Loud, unmissable boot warning: this is a temporary, submission-only bypass of the normal
  // OAuth login, not a product feature. Never log the password or the email itself.
  console.warn(
    "\n" +
    "==================== WARNING: TEST LOGIN ENABLED ====================\n" +
    "Password login (POST /auth/qa) is ENABLED on this deployment.\n" +
    "This exists ONLY for App Store / Google Play review.\n" +
    "TURN IT OFF (TEST_LOGIN_ENABLED=false) AS SOON AS THE APP IS APPROVED.\n" +
    "======================================================================\n"
  );
}

validateTestLoginConfig();

// Fail-fast: the min frontend version must be valid semver. A malformed value
// (e.g. "1.2" or "v1.2.0") would otherwise silently ship a broken version gate
// to every client. Never include the value itself in the error message.
function validateMinFrontendVersionConfig(): void {
  if (!SEMVER_REGEX.test(ENV.MIN_FRONTEND_VERSION)) {
    throw new Error(
      "MIN_FRONTEND_VERSION must be a valid semver string (e.g. \"1.0.0\")."
    );
  }
}

validateMinFrontendVersionConfig();

// Fail-fast: a malformed PUBLIC_API_URL would be baked into every stored photo URL.
function validatePublicApiUrlConfig(): void {
  let url: URL;
  try {
    url = new URL(ENV.PUBLIC_API_URL);
  } catch {
    throw new Error("PUBLIC_API_URL must be an absolute URL (e.g. \"https://api.example.com\").");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("PUBLIC_API_URL must be an http(s) URL.");
  }
  if (ENV.NODE_ENV === "production" && url.protocol !== "https:") {
    console.warn("[env] PUBLIC_API_URL is not https: photo URLs given to clients will be plain http.");
  }
}

validatePublicApiUrlConfig();

function validateS3EndpointConfig(): void {
  try {
    new URL(ENV.S3_ENDPOINT);
  } catch {
    throw new Error("S3_ENDPOINT must be an absolute URL (e.g. \"http://seaweedfs:8333\").");
  }
}

validateS3EndpointConfig();

export default ENV;