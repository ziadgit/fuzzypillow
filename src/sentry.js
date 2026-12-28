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
//   - `sendDefaultPii: false` keeps IP addresses and user-agent data out of
//     events.
//   - Session Replay is not installed at all, so no user session is ever
//     recorded.
import * as Sentry from "@sentry/browser";

const dsn = import.meta.env.VITE_SENTRY_DSN;
const environment = import.meta.env.VITE_SENTRY_ENVIRONMENT ?? "development";
const release = import.meta.env.VITE_SENTRY_RELEASE;
const tracesSampleRate = Number(
  import.meta.env.VITE_SENTRY_TRACES_SAMPLE_RATE ?? "1.0",
);

if (dsn) {
  Sentry.init({
    dsn,
    environment,
    release,
    tracesSampleRate,
    sendDefaultPii: false,
  });
  // Exposed so the ReScript application can report a handled error without
  // duplicating the SDK's configuration.
  globalThis.__sentry = Sentry;
}
