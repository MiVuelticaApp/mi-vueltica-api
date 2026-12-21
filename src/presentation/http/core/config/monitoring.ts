import * as Sentry from "@sentry/node";
import ENV from "./env";

// Error reporting (Sentry). Off without SENTRY_DSN. Imported first in server.ts so uncaught exceptions and
// unhandled rejections are reported from boot on. Only errors are sent (no tracing), and never request headers,
// bodies or cookies: they carry Google / Apple id tokens, JWTs and personal data (#4, Ley 8968).
if (ENV.SENTRY_DSN) {
  Sentry.init({
    dsn: ENV.SENTRY_DSN,
    environment: ENV.NODE_ENV,
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
    // Second guard, in case an integration attaches request data anyway.
    beforeSend(event) {
      if (event.request) {
        delete event.request.headers;
        delete event.request.data;
        delete event.request.cookies;
        delete event.request.query_string;
      }
      delete event.user;
      return event;
    },
  });
}

/** Reports an unexpected (5xx) error. A no-op without SENTRY_DSN. */
export function captureError(error: unknown): void {
  if (ENV.SENTRY_DSN) Sentry.captureException(error);
}
