import { defineConfig } from "vite";

// Vercel sets the commit of each build, so the Sentry release never goes stale.
if (!process.env.VITE_SENTRY_RELEASE && process.env.VERCEL_GIT_COMMIT_SHA) {
  process.env.VITE_SENTRY_RELEASE = process.env.VERCEL_GIT_COMMIT_SHA;
}

export default defineConfig({
  // The WorkOS redirect URI is registered for this exact origin, so the local
  // port is pinned: silently moving to another port would break sign-in.
  server: { port: 5173, strictPort: true },
  preview: { port: 4173, strictPort: true },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // Source maps let Sentry show the original line in a production stack
    // trace. The maps themselves are uploaded to Sentry at build time, not
    // published from the site.
    sourcemap: true,
    rollupOptions: {
      output: {
        // Keep the monitoring vendor SDK in its own chunk. The application's
        // own bundle must stay free of dynamic CSS injection and remote asset
        // loading; the vendor chunk is checked separately so an unused
        // optional SDK feature cannot be mistaken for application behaviour.
        codeSplitting: {
          groups: [
            {
              name: "sentry",
              test: /node_modules[\\/]@sentry[\\/]/,
            },
          ],
        },
      },
    },
  },
});
