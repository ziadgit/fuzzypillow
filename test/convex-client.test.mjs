import assert from "node:assert/strict";
import test from "node:test";
import { runtimeAppSource } from "../lib/es6/src/Rescript/ConvexAppSource.res.mjs";
import { createConvexReadingRoomSource } from "../lib/es6/src/Rescript/ConvexReadingRoomSource.res.mjs";

const address = "https://example-deployment-1.convex.cloud";

// Other suites pass a fake client, so only this one builds the real clients.
test("the browser sources construct the real Convex clients", (t) => {
  // The client keeps a connection timer that would hold the process open.
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const opened = [];
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = class {
    constructor(url) {
      opened.push(String(url));
    }
    close() {}
    send() {}
  };
  globalThis.FUZZYPILLOW_CONVEX_URL = address;
  t.after(() => {
    globalThis.WebSocket = originalSocket;
    delete globalThis.FUZZYPILLOW_CONVEX_URL;
  });

  assert.equal(typeof runtimeAppSource()?.readingRoom.initializeAuth, "function");
  assert.equal(
    typeof createConvexReadingRoomSource(address).initializeAuth,
    "function",
  );
  assert.ok(opened.length > 0);
  assert.ok(opened.every((url) => url.startsWith("wss://example-deployment-1.")));
});
