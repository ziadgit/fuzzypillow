import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import {
  PRESET_TOKENS,
  analyzeThemeContrast,
  normalizeThemeTokens,
  shouldApplyPublishedThemeVersion,
  themeLimits,
  themeToCssVariables,
  validateThemeTokens,
  validateThemeTokensForPublish,
} from "../.artifacts/convex/themeModel.mjs";
import {
  analyzeThemeContrast as analyzeThemeContrastRescript,
  parseTokens as parseTokensRescript,
  presetTokens as presetTokensRescript,
  shouldApplyPublishedThemeVersion as shouldApplyPublishedThemeVersionRescript,
  themeToCssVariables as themeToCssVariablesRescript,
  validateThemeTokens as validateThemeTokensRescript,
  validateThemeTokensForPublish as validateThemeTokensForPublishRescript,
} from "../lib/es6/src/Rescript/ThemeDomain.res.mjs";
import { getCounters } from "./doubles/registry.mjs";

let originalFetch;
let blockedNetworkCalls = 0;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  blockedNetworkCalls = 0;
  globalThis.fetch = async () => {
    blockedNetworkCalls += 1;
    throw new Error("network access is forbidden in theme validation");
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
const setAt = (value, path, next) => {
  const keys = path.split(".");
  const parent = keys.slice(0, -1).reduce((current, key) => current[key], value);
  parent[keys.at(-1)] = next;
};
const deleteAt = (value, path) => {
  const keys = path.split(".");
  const parent = keys.slice(0, -1).reduce((current, key) => current[key], value);
  delete parent[keys.at(-1)];
};
const hasIssue = (result, path, code) =>
  result.valid === false &&
  result.errors.some((issue) => issue.path === path && issue.code === code);

const validValues = [
  ["typography.heading", ["geometric", "grotesque", "serif", "mono"]],
  ["typography.body", ["sans", "serif", "mono"]],
  ["typography.scaleRatio", [1.125, 1.2, 1.25, 1.333]],
  ["typography.baseFontSizePx", [16, 17, 18]],
  ["spacing.scale", ["compact", "normal", "airy"]],
  ["spacing.measure", ["narrow", "normal", "wide"]],
  ["border.weightPx", [1, 2, 3]],
  ["density", ["compact", "comfortable"]],
  ["accents.geometry", ["none", "circle", "bar", "quarterArc"]],
];

const invalidCases = [
  ["schemaVersion", 2, "schemaVersion", "bad_schema_version"],
  ["schemaVersion", "1", "schemaVersion", "bad_schema_version"],
  ["typography.heading", "display", "typography.heading", "bad_enum"],
  ["typography.body", 12, "typography.body", "bad_enum"],
  ["typography.scaleRatio", 1.1, "typography.scaleRatio", "bad_number"],
  ["typography.scaleRatio", "1.25", "typography.scaleRatio", "bad_number"],
  ["typography.baseFontSizePx", 15, "typography.baseFontSizePx", "bad_number"],
  ["spacing.scale", "wide", "spacing.scale", "bad_enum"],
  ["spacing.measure", "huge", "spacing.measure", "bad_enum"],
  ["border.weightPx", 4, "border.weightPx", "bad_number"],
  ["density", "dense", "density", "bad_enum"],
  ["accents.geometry", "triangle", "accents.geometry", "bad_enum"],
  ["palette.background", "#abc", "palette.background", "bad_color"],
  ["palette.surface", "#abcd", "palette.surface", "bad_color"],
  ["palette.ink", "#11223344", "palette.ink", "bad_color"],
  ["palette.ink", "red", "palette.ink", "bad_color"],
  ["palette.inkMuted", "rgb(1, 2, 3)", "palette.inkMuted", "bad_color"],
  ["palette.accent", 123456, "palette.accent", "bad_color"],
  ["palette.accentInk", "#12345", "palette.accentInk", "bad_color"],
  ["palette.rule", "#12zz45", "palette.rule", "bad_color"],
  ["palette.focus", "#12345", "palette.focus", "bad_color"],
  ["palette.background", undefined, "palette.background", "bad_color"],
  ["typography.scaleRatio", undefined, "typography.scaleRatio", "bad_number"],
  ["density", undefined, "density", "bad_enum"],
  ["palette", undefined, "palette", "bad_enum"],
];

test("accepts every closed token value and rejects every malformed shape as a whole", () => {
  assert.deepEqual(validateThemeTokens(PRESET_TOKENS), {
    valid: true,
    warnings: analyzeThemeContrast(PRESET_TOKENS).warnings,
  });

  for (const [path, values] of validValues) {
    for (const value of values) {
      const tokens = clone(PRESET_TOKENS);
      setAt(tokens, path, value);
      assert.equal(validateThemeTokens(tokens).valid, true, `${path}=${value}`);
    }
  }
  for (const name of Object.keys(PRESET_TOKENS.palette)) {
    const tokens = clone(PRESET_TOKENS);
    setAt(tokens, `palette.${name}`, "#a1b2c3");
    assert.equal(validateThemeTokens(tokens).valid, true, name);
  }

  for (const [path, value, issuePath, code] of invalidCases) {
    const tokens = clone(PRESET_TOKENS);
    setAt(tokens, path, value);
    const result = validateThemeTokens(tokens);
    assert.equal(result.valid, false, `${path}=${String(value)}`);
    assert.equal(hasIssue(result, issuePath, code), true, `${path}: ${JSON.stringify(result)}`);
  }

  for (const path of [
    "schemaVersion",
    "palette",
    "typography",
    "spacing",
    "border",
    "density",
    "accents",
  ]) {
    const tokens = clone(PRESET_TOKENS);
    deleteAt(tokens, path);
    const result = validateThemeTokens(tokens);
    assert.equal(hasIssue(result, path, "missing_key"), true, path);
  }

  for (const path of [
    "palette.background",
    "typography.scaleRatio",
    "spacing.measure",
    "border.weightPx",
    "accents.geometry",
  ]) {
    const tokens = clone(PRESET_TOKENS);
    deleteAt(tokens, path);
    const result = validateThemeTokens(tokens);
    assert.equal(hasIssue(result, path, "missing_key"), true, path);
  }

  for (const path of ["palette", "typography", "spacing", "border", "accents"]) {
    const tokens = clone(PRESET_TOKENS);
    setAt(tokens, path, { ...tokens[path], extra: true });
    const result = validateThemeTokens(tokens);
    assert.equal(hasIssue(result, `${path}.extra`, "unknown_key"), true, path);
  }

  const withExtra = clone(PRESET_TOKENS);
  withExtra.extra = true;
  assert.equal(
    hasIssue(validateThemeTokens(withExtra), "extra", "unknown_key"),
    true,
  );
  assert.equal(hasIssue(validateThemeTokens(null), "", "bad_enum"), true);
});

test("normalizes accepted colors, preserves the preset, and reports informational warnings", () => {
  const lowercase = clone(PRESET_TOKENS);
  lowercase.palette.background = "#f5efe3";
  const normalized = normalizeThemeTokens(lowercase);
  assert.equal(normalized?.palette.background, "#F5EFE3");
  assert.deepEqual(PRESET_TOKENS, presetTokensRescript());
  assert.equal(Object.isFrozen(PRESET_TOKENS), true);

  const analysis = analyzeThemeContrast(PRESET_TOKENS);
  assert.equal(analysis.valid, true);
  assert.equal(analysis.hardFailures.length, 0);
  assert.deepEqual(
    analysis.warnings.map((warning) => warning.pair),
    ["accent/background", "accent/surface", "accentInk/accent"],
  );
  assert.equal(validateThemeTokensForPublish(PRESET_TOKENS).valid, true);
});

test("pins WCAG contrast floors and distinguishes warnings from publish failures", () => {
  const blackOnWhite = clone(PRESET_TOKENS);
  blackOnWhite.palette.background = "#FFFFFF";
  blackOnWhite.palette.surface = "#FFFFFF";
  blackOnWhite.palette.ink = "#000000";
  const blackAnalysis = analyzeThemeContrast(blackOnWhite);
  assert.equal(
    blackAnalysis.hardPairs.find((pair) => pair.pair === "ink/background")?.ratio,
    21,
  );

  const borderline = clone(PRESET_TOKENS);
  borderline.palette.background = "#FFFFFF";
  borderline.palette.ink = "#767676";
  const borderlinePair = analyzeThemeContrast(borderline).hardPairs.find(
    (pair) => pair.pair === "ink/background",
  );
  assert.equal(borderlinePair?.ratio, 4.54);
  assert.equal(borderlinePair?.pass, true);

  const hardPairs = [
    ["ink/background", "ink", "background"],
    ["ink/surface", "ink", "surface"],
    ["inkMuted/background", "inkMuted", "background"],
    ["inkMuted/surface", "inkMuted", "surface"],
    ["accent/background", "accent", "background"],
    ["accent/surface", "accent", "surface"],
    ["accentInk/accent", "accentInk", "accent"],
    ["focus/background", "focus", "background"],
    ["focus/surface", "focus", "surface"],
  ];
  for (const [pair, foreground, background] of hardPairs) {
    const passing = clone(PRESET_TOKENS);
    setAt(passing, `palette.${foreground}`, "#000000");
    setAt(passing, `palette.${background}`, "#FFFFFF");
    assert.equal(
      analyzeThemeContrast(passing).hardPairs.find((entry) => entry.pair === pair)?.pass,
      true,
      pair,
    );

    const failing = clone(PRESET_TOKENS);
    setAt(failing, `palette.${foreground}`, foreground === "focus" ? "#999999" : "#777777");
    setAt(failing, `palette.${background}`, "#FFFFFF");
    const failedPair = analyzeThemeContrast(failing).hardPairs.find(
      (entry) => entry.pair === pair,
    );
    assert.equal(failedPair?.pass, false, pair);
    assert.equal(validateThemeTokens(failing).valid, true, pair);
    assert.equal(validateThemeTokensForPublish(failing).valid, false, pair);
  }

  const lowRule = clone(PRESET_TOKENS);
  lowRule.palette.background = "#FFFFFF";
  lowRule.palette.rule = "#999999";
  const ruleAnalysis = analyzeThemeContrast(lowRule);
  assert.equal(
    ruleAnalysis.warnings.some(
      (warning) => warning.pair === "rule/background" && !warning.pass,
    ),
    true,
  );
  assert.equal(
    ruleAnalysis.hardFailures.some((failure) => failure.pair.startsWith("rule/")),
    false,
  );
  assert.equal(validateThemeTokensForPublish(lowRule).valid, true);
});

test("emits exactly 21 fixed CSS variables and byte-identical preset fallback", () => {
  const expectedKeys = [
    "--b-background",
    "--b-surface",
    "--b-ink",
    "--b-ink-muted",
    "--b-accent",
    "--b-accent-ink",
    "--b-rule",
    "--b-focus",
    "--b-border-w",
    "--b-space-unit",
    "--b-measure",
    "--b-step-0",
    "--b-step-1",
    "--b-step-2",
    "--b-step-3",
    "--b-step-4",
    "--b-step-5",
    "--b-step-6",
    "--b-row-pad",
    "--b-font-heading",
    "--b-font-body",
  ];
  const variables = themeToCssVariables(PRESET_TOKENS);
  assert.deepEqual(Object.keys(variables), expectedKeys);
  assert.equal(expectedKeys.length, 21);
  assert.deepEqual(
    Object.keys(variables).filter((key) => key.startsWith("--b-step-")),
    expectedKeys.filter((key) => key.startsWith("--b-step-")),
  );
  assert.deepEqual(themeToCssVariables({ invalid: true }), variables);
  assert.equal(variables["--b-step-2"], "1rem");
  assert.equal(variables["--b-space-unit"], "6px");
  assert.equal(variables["--b-row-pad"], "18px");

  for (const scaleRatio of [1.125, 1.2, 1.25, 1.333]) {
    for (const baseFontSizePx of [16, 17, 18]) {
      const tokens = clone(PRESET_TOKENS);
      tokens.typography.scaleRatio = scaleRatio;
      tokens.typography.baseFontSizePx = baseFontSizePx;
      const map = themeToCssVariables(tokens);
      for (let index = 0; index <= 6; index += 1) {
        const raw = (baseFontSizePx / 16) * scaleRatio ** (index - 2);
        const rounded = Math.floor(raw * 10_000 + 0.5) / 10_000;
        assert.equal(map[`--b-step-${index}`], `${rounded}rem`);
      }
    }
  }
});

test("guards published-theme versions against stale subscription frames", () => {
  const cases = [
    [0, 1, true],
    [1, 1, false],
    [1, 2, true],
    [2, 1, false],
  ];
  for (const [current, next, expected] of cases) {
    assert.equal(
      shouldApplyPublishedThemeVersion(current === 0 ? undefined : current, next),
      expected,
    );
    assert.equal(
      shouldApplyPublishedThemeVersionRescript(current, next),
      expected,
    );
  }
});

test("activates the compiled preset on the browser theme root", async () => {
  const attributes = {};
  const properties = {};
  const root = {
    textContent: "",
    style: {
      setProperty(name, value) {
        properties[name] = value;
      },
    },
    setAttribute(name, value) {
      attributes[name] = value;
    },
    appendChild() {},
  };
  const fakeDocument = {
    querySelector(selector) {
      return selector === "#root" ? root : null;
    },
    createElement() {
      return {
        textContent: "",
        setAttribute() {},
        appendChild() {},
      };
    },
  };
  const previousDocument = globalThis.document;
  const previousConvexUrl = globalThis.FUZZYPILLOW_CONVEX_URL;
  try {
    globalThis.document = fakeDocument;
    delete globalThis.FUZZYPILLOW_CONVEX_URL;
    await import("../lib/es6/src/Rescript/App.res.mjs?fp019-preset-theme");
    assert.equal(attributes["data-fuzzypillow-theme"], "preset");
    assert.deepEqual(properties, themeToCssVariables(PRESET_TOKENS));
    assert.equal(Object.keys(properties).length, 21);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousConvexUrl === undefined) delete globalThis.FUZZYPILLOW_CONVEX_URL;
    else globalThis.FUZZYPILLOW_CONVEX_URL = previousConvexUrl;
  }
});

test("keeps ReScript and Convex-bundle theme outputs identical and artifacts local", async () => {
  const cases = [PRESET_TOKENS, null, undefined];
  for (const [path, values] of validValues) {
    for (const value of values) {
      const tokens = clone(PRESET_TOKENS);
      setAt(tokens, path, value);
      cases.push(tokens);
    }
  }
  for (const [path, value] of invalidCases) {
    const tokens = clone(PRESET_TOKENS);
    setAt(tokens, path, value);
    cases.push(tokens);
  }
  for (const path of [
    "schemaVersion",
    "palette",
    "typography",
    "spacing",
    "border",
    "density",
    "accents",
  ]) {
    const tokens = clone(PRESET_TOKENS);
    deleteAt(tokens, path);
    cases.push(tokens);
  }
  for (const path of ["palette", "typography", "spacing", "border", "accents"]) {
    const tokens = clone(PRESET_TOKENS);
    setAt(tokens, path, { ...tokens[path], extra: true });
    cases.push(tokens);
  }
  for (const path of [
    "palette.background",
    "typography.scaleRatio",
    "spacing.measure",
    "border.weightPx",
    "accents.geometry",
  ]) {
    const tokens = clone(PRESET_TOKENS);
    deleteAt(tokens, path);
    cases.push(tokens);
  }
  const lowercase = clone(PRESET_TOKENS);
  lowercase.palette.background = "#f5efe3";
  cases.push(lowercase);
  const blackOnWhite = clone(PRESET_TOKENS);
  blackOnWhite.palette.background = "#FFFFFF";
  blackOnWhite.palette.ink = "#000000";
  cases.push(blackOnWhite);
  const belowFloor = clone(PRESET_TOKENS);
  belowFloor.palette.background = "#FFFFFF";
  belowFloor.palette.ink = "#777777";
  cases.push(belowFloor);

  for (const input of cases) {
    const boundary = validateThemeTokens(input);
    const direct = validateThemeTokensRescript(input);
    const normalizedDirect = direct.valid
      ? { valid: true, warnings: direct.warnings }
      : { valid: false, errors: direct.errors };
    assert.deepEqual(boundary, normalizedDirect);
    assert.deepEqual(
      normalizeThemeTokens(input),
      parseTokensRescript(input).tokens ?? null,
    );
    assert.deepEqual(
      analyzeThemeContrast(input),
      analyzeThemeContrastRescript(input),
    );
    assert.deepEqual(
      validateThemeTokensForPublish(input),
      validateThemeTokensForPublishRescript(input),
    );
    assert.deepEqual(themeToCssVariables(input), themeToCssVariablesRescript(input));
  }

  const generated = await readFile(
    new URL("../lib/es6/src/Rescript/ThemeDomain.res.mjs", import.meta.url),
    "utf8",
  );
  const boundary = await readFile(
    new URL("../convex/themeModel.ts", import.meta.url),
    "utf8",
  );
  const css = await readFile(new URL("../src/theme.css", import.meta.url), "utf8");
  assert.match(generated, /Generated by ReScript/);
  assert.match(
    boundary,
    /from "\.\.\/lib\/es6\/src\/Rescript\/ThemeDomain\.res\.mjs"/,
  );
  assert.doesNotMatch(
    generated,
    /\b(?:fetch|XMLHttpRequest|WebSocket)\s*\(|from ["']node:https?["']/,
  );
  assert.match(css, /outline:\s*2px solid var\(--b-focus\)/);
  assert.match(css, /outline-offset:\s*2px/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.doesNotMatch(css, /@import|@font-face|url\s*\(/i);
  assert.equal(themeLimits.THEME_SCHEMA_VERSION, 1);
  assert.equal(themeLimits.CONTRAST_NORMAL_TEXT_MIN, 4.5);
  assert.equal(themeLimits.CONTRAST_UI_MIN, 3);
  assert.equal(themeLimits.CONTRAST_AAA_INFO, 7);
  assert.equal(themeLimits.MAX_THEME_HISTORY_ITEMS, 50);
});
