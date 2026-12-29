// Browser-side Sentry initialization.
//
// Sentry is the project's second Build Break partner: it captures runtime
// errors from the public client so failures are visible instead of silent.
//
// Configuration comes only from the build environment. The DSN is a public
// identifier, not a secret; the server-side key pair (none for Sentry) and the
// provider/auth secrets never pass through here.
//
// Two deliberate privacy choices, matching the builder's instruction:
//   - No default personal information. SDK v11 ignores `sendDefaultPii` and
//     collects by default, so `dataCollection` is what keeps IP addresses,
//     user-agent data, and query strings (the sign-in callback carries a
//     one-time code in one) out of events.
//   - Session Replay is not installed at all, so no user session is ever
//     recorded.
import * as Sentry from "@sentry/browser";

const dsn = import.meta.env.VITE_SENTRY_DSN;
const environment = import.meta.env.VITE_SENTRY_ENVIRONMENT || import.meta.env.MODE;
const release = import.meta.env.VITE_SENTRY_RELEASE || undefined;
const tracesSampleRate = Number(
  import.meta.env.VITE_SENTRY_TRACES_SAMPLE_RATE ||
    (environment === "production" ? "0.1" : "1.0"),
);

if (dsn) {
  Sentry.init({
    dsn,
    environment,
    release,
    tracesSampleRate,
    sendDefaultPii: false,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      stackFrameVariables: false,
    },
  });
  // Exposed so the ReScript application can report a handled error without
  // duplicating the SDK's configuration.
  globalThis.__sentry = Sentry;
}
