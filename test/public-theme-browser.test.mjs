import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { getFunctionName } from "convex/server";
import {
  PRESET_TOKENS,
  themeToCssVariables,
} from "../.artifacts/convex/themeModel.mjs";
import { getCounters } from "./doubles/registry.mjs";

let originalFetch;
let blockedNetworkCalls = 0;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  blockedNetworkCalls = 0;
  globalThis.fetch = async () => {
    blockedNetworkCalls += 1;
    throw new Error("network access is forbidden in public theme tests");
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  assert.equal(blockedNetworkCalls, 0);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

const clone = (value) => structuredClone(value);

const changedTokens = (heading = "serif") => {
  const tokens = clone(PRESET_TOKENS);
  tokens.palette.background = "#FFFFFF";
  tokens.palette.surface = "#FFFFFF";
  tokens.typography.heading = heading;
  return tokens;
};

const publishedFrame = (tokens, versionNumber, publishedAt = 1_000) => ({
  state: "published",
  versionNumber,
  tokens,
  publishedAt,
});

const createRoot = () => {
  const attributes = {};
  const properties = {};
  let propertyWrites = 0;
  return {
    attributes,
    properties,
    get propertyWrites() {
      return propertyWrites;
    },
    element: {
      style: {
        setProperty(name, value) {
          propertyWrites += 1;
          properties[name] = value;
        },
      },
      setAttribute(name, value) {
        attributes[name] = value;
      },
    },
  };
};

const createClient = () => {
  const updates = [];
  return {
    updates,
    client: {
      onUpdate(reference, args, onPage, onError) {
        const update = {
          name: getFunctionName(reference),
          args,
          onPage,
          onError,
          stopped: false,
        };
        updates.push(update);
        return () => {
          update.stopped = true;
        };
      },
      setAuth() {},
      subscribeToConnectionState() {
        return () => {};
      },
      close: async () => {},
    },
  };
};

test("applies the newest valid public frame and falls back without partial application", async () => {
  const theme = await import(
    "../lib/es6/src/Rescript/ThemeBrowser.res.mjs"
  );
  const root = createRoot();
  const controller = theme.makeThemeController();

  theme.applyPresetTheme(root.element);
  assert.equal(root.attributes["data-fuzzypillow-theme"], "preset");
  assert.deepEqual(root.properties, themeToCssVariables(PRESET_TOKENS));

  const first = changedTokens("serif");
  assert.equal(
    theme.applyPublishedThemeFrame(
      root.element,
      controller,
      publishedFrame(first, 1),
    ),
    true,
  );
  assert.equal(root.attributes["data-fuzzypillow-theme"], "published");
  assert.deepEqual(root.properties, themeToCssVariables(first));
  assert.equal(Object.keys(root.properties).length, 21);

  const writesBeforeStaleFrame = root.propertyWrites;
  assert.equal(
    theme.applyPublishedThemeFrame(
      root.element,
      controller,
      publishedFrame(changedTokens("mono"), 1),
    ),
    false,
  );
  assert.equal(root.propertyWrites, writesBeforeStaleFrame);
  assert.deepEqual(root.properties, themeToCssVariables(first));

  const second = changedTokens("grotesque");
  assert.equal(
    theme.applyPublishedThemeFrame(
      root.element,
      controller,
      publishedFrame(second, 2),
    ),
    true,
  );
  assert.deepEqual(root.properties, themeToCssVariables(second));

  assert.equal(
    theme.applyPublishedThemeFrame(root.element, controller, {
      state: "published",
      versionNumber: 3,
      tokens: { schemaVersion: 2 },
      publishedAt: 3,
    }),
    true,
  );
  assert.equal(root.attributes["data-fuzzypillow-theme"], "preset");
  assert.deepEqual(root.properties, themeToCssVariables(PRESET_TOKENS));
  assert.equal(Object.keys(root.properties).length, 21);

  assert.equal(
    theme.applyPublishedThemeFrame(
      root.element,
      controller,
      publishedFrame(second, 2),
    ),
    true,
  );
  assert.deepEqual(root.properties, themeToCssVariables(second));
});

test("subscribes to the public Convex projection and converges two observers after publish, revert, and reconnect", async () => {
  const theme = await import(
    "../lib/es6/src/Rescript/ThemeBrowser.res.mjs"
  );
  const sourceModule = await import(
    "../lib/es6/src/Rescript/ConvexReadingRoomSource.res.mjs"
  );
  const firstClient = createClient();
  const secondClient = createClient();
  const firstSource = sourceModule.makeConvexReadingRoomSource(
    firstClient.client,
    firstClient.client,
  );
  const secondSource = sourceModule.makeConvexReadingRoomSource(
    secondClient.client,
    secondClient.client,
  );
  const firstRoot = createRoot();
  const secondRoot = createRoot();
  const firstController = theme.makeThemeController();
  const secondController = theme.makeThemeController();
  const errors = [];
  const stopFirst = firstSource.subscribePublishedTheme(
    (frame) => {
      theme.applyPublishedThemeFrame(
        firstRoot.element,
        firstController,
        frame,
      );
    },
    (code) => errors.push(code),
  );
  const stopSecond = secondSource.subscribePublishedTheme(
    (frame) => {
      theme.applyPublishedThemeFrame(
        secondRoot.element,
        secondController,
        frame,
      );
    },
    (code) => errors.push(code),
  );

  const firstUpdate = firstClient.updates.find(
    (update) => update.name === "themes:publishedTheme",
  );
  const secondUpdate = secondClient.updates.find(
    (update) => update.name === "themes:publishedTheme",
  );
  assert.ok(firstUpdate);
  assert.ok(secondUpdate);
  assert.deepEqual(firstUpdate.args, {});
  assert.deepEqual(secondUpdate.args, {});

  const versionOne = changedTokens("serif");
  const versionTwo = changedTokens("mono");
  firstUpdate.onPage(publishedFrame(versionOne, 1));
  secondUpdate.onPage(publishedFrame(versionOne, 1));
  firstUpdate.onPage(publishedFrame(versionTwo, 2));
  secondUpdate.onPage(publishedFrame(versionTwo, 2));
  assert.deepEqual(firstRoot.properties, themeToCssVariables(versionTwo));
  assert.deepEqual(secondRoot.properties, themeToCssVariables(versionTwo));

  firstUpdate.onPage(publishedFrame(versionOne, 3));
  secondUpdate.onPage(publishedFrame(versionOne, 3));
  assert.deepEqual(firstRoot.properties, themeToCssVariables(versionOne));
  assert.deepEqual(secondRoot.properties, themeToCssVariables(versionOne));

  firstUpdate.onPage(publishedFrame(versionOne, 3));
  secondUpdate.onPage(publishedFrame(versionOne, 3));
  assert.deepEqual(firstRoot.properties, themeToCssVariables(versionOne));
  assert.deepEqual(secondRoot.properties, themeToCssVariables(versionOne));

  firstUpdate.onError({ data: { code: "query_error" } });
  assert.deepEqual(errors, ["query_error"]);
  assert.deepEqual(firstRoot.properties, themeToCssVariables(versionOne));

  firstUpdate.onPage({
    ...publishedFrame(versionTwo, 4),
    publishedBy: "private-subject",
  });
  assert.deepEqual(firstRoot.properties, themeToCssVariables(PRESET_TOKENS));

  stopFirst();
  stopSecond();
  assert.equal(firstUpdate.stopped, true);
  assert.equal(secondUpdate.stopped, true);
  await firstSource.close();
  await secondSource.close();
});
