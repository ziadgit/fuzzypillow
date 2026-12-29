// A real DSN belongs in the build environment, never in a checked-in file.
const sentryDsn = /https?:\/\/[0-9a-f]{32}(?::[0-9a-f]{32})?@[\w.-]*sentry\.io\/\d+/i;

export const findSentryDsn = (text) => sentryDsn.test(text);
