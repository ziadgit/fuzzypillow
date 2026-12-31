import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  presetTokens as presetTokensRescript,
  themeToCssVariables as themeToCssVariablesRescript,
} from "../lib/es6/src/Rescript/ThemeDomain.res.mjs";

const css = await readFile(new URL("../src/theme.css", import.meta.url), "utf8");

const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(
  ([, selectors, body]) => ({
    selectors: selectors.split(",").map((selector) => selector.trim()),
    declarations: new Map(
      [...body.matchAll(/([\w-]+)\s*:\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]),
    ),
  }),
);

const declared = (selector, property) => {
  const found = rules.filter(
    (rule) => rule.selectors.includes(selector) && rule.declarations.has(property),
  );
  assert.equal(found.length, 1, `${selector} must declare ${property} exactly once`);
  return found[0].declarations.get(property);
};

const tokensWith = (change) => {
  const tokens = structuredClone(presetTokensRescript());
  change(tokens);
  return tokens;
};

const substitute = (value, variables) =>
  value.replace(/var\((--[\w-]+)\)/g, (_, name) => {
    assert.ok(name in variables, `unknown variable ${name}`);
    return variables[name];
  });

const pixels = (text) => {
  const calc = text.match(/^calc\((.+) \* ([\d.]+)\)$/);
  if (calc) return pixels(calc[1]) * Number(calc[2]);
  const px = text.match(/^([\d.]+)px$/);
  assert.ok(px, `unsupported length: ${text}`);
  return Number(px[1]);
};

const resolvedPixels = (selector, property, variables) =>
  pixels(substitute(declared(selector, property), variables));

const ROOT = "#root[data-fuzzypillow-theme]";
const TITLE = "#root > header > h1";
const TAGLINE = "#root > header > p";
const SECTION_HEADING = "#root > section > h2";
const FEED_ENTRY_HEADING = 'ol[aria-label="Chronological feed"] h3';
const LIBRARY_ENTRY_HEADING = 'ul[aria-label="Curated article library"] h3';
const FEED_ENTRY_LABEL = 'ol[aria-label="Chronological feed"] article > span';
const LIBRARY_ENTRY_LABEL = 'ul[aria-label="Curated article library"] article > span';
const FEED_ROW = 'ol[aria-label="Chronological feed"] > li';
const LIBRARY_ROW = 'ul[aria-label="Curated article library"] > li';
const SECTION = "#root > section";
const FEED_ENTRY = 'ol[aria-label="Chronological feed"] article';
const FEED_SOURCE = 'ol[aria-label="Chronological feed"] h3 + p';
const LIBRARY_SOURCE = 'ul[aria-label="Curated article library"] h3 + p';

test("gives the reading room a centred column that follows the published measure", () => {
  assert.equal(declared(ROOT, "max-width"), "var(--b-measure)");
  assert.equal(declared(ROOT, "margin-inline"), "auto");

  const measures = ["narrow", "normal", "wide"].map((measure) =>
    substitute(
      declared(ROOT, "max-width"),
      themeToCssVariablesRescript(tokensWith((tokens) => (tokens.spacing.measure = measure))),
    ),
  );
  assert.deepEqual(measures, ["64ch", "72ch", "88ch"]);
  assert.equal(new Set(measures).size, 3);
});

test("takes the page margin from the stylesheet and the gutter from the spacing unit", () => {
  assert.equal(declared("body", "margin"), "0");

  const compact = themeToCssVariablesRescript(
    tokensWith((tokens) => (tokens.spacing.scale = "compact")),
  );
  const airy = themeToCssVariablesRescript(tokensWith((tokens) => (tokens.spacing.scale = "airy")));
  assert.equal(resolvedPixels(ROOT, "padding-inline", compact), 4);
  assert.equal(resolvedPixels(ROOT, "padding-inline", airy), 8);
  assert.equal(resolvedPixels(ROOT, "padding-block", compact), 12);
});

test("sets title, tagline, headings, and entries from the published type scale", () => {
  const preset = themeToCssVariablesRescript(presetTokensRescript());
  const changed = themeToCssVariablesRescript(
    tokensWith((tokens) => {
      tokens.typography.scaleRatio = 1.333;
      tokens.typography.baseFontSizePx = 18;
    }),
  );
  const expectations = [
    [TITLE, "--b-step-5"],
    [TAGLINE, "--b-step-1"],
    [SECTION_HEADING, "--b-step-4"],
    [FEED_ENTRY_HEADING, "--b-step-3"],
    [LIBRARY_ENTRY_HEADING, "--b-step-3"],
    [FEED_ENTRY_LABEL, "--b-step-0"],
    [LIBRARY_ENTRY_LABEL, "--b-step-0"],
  ];
  for (const [selector, variable] of expectations) {
    const value = declared(selector, "font-size");
    assert.equal(value, `var(${variable})`, `${selector} must use ${variable}`);
    assert.equal(substitute(value, preset), preset[variable]);
    assert.notEqual(substitute(value, preset), substitute(value, changed), selector);
  }
});

test("takes row and section spacing from the density and spacing unit, not the browser", () => {
  assert.equal(declared(FEED_ROW, "padding"), "var(--b-row-pad)");
  assert.equal(declared(LIBRARY_ROW, "padding"), "var(--b-row-pad)");
  assert.equal(declared(SECTION, "margin-block-end"), "calc(var(--b-space-unit) * 4)");

  const normal = themeToCssVariablesRescript(presetTokensRescript());
  assert.equal(resolvedPixels(FEED_ROW, "padding", normal), 18);
  assert.equal(resolvedPixels(SECTION, "margin-block-end", normal), 24);

  const compact = themeToCssVariablesRescript(
    tokensWith((tokens) => {
      tokens.spacing.scale = "compact";
      tokens.density = "compact";
    }),
  );
  assert.equal(resolvedPixels(FEED_ROW, "padding", compact), 8);
  assert.equal(resolvedPixels(SECTION, "margin-block-end", compact), 16);
});

test("lists rows without an ordinal marker and sets the label as a badge beside the title", () => {
  assert.equal(declared(FEED_ROW, "list-style"), "none");
  assert.equal(declared(LIBRARY_ROW, "list-style"), "none");

  assert.equal(declared(FEED_ENTRY, "display"), "flex");
  assert.equal(declared(FEED_ENTRY, "flex-wrap"), "wrap");
  assert.equal(declared(FEED_ENTRY_LABEL, "order"), "1");
  assert.ok(
    rules.some(
      (rule) =>
        rule.selectors.includes('ol[aria-label="Chronological feed"] article > p') &&
        rule.declarations.get("flex-basis") === "100%",
    ),
    "each attribution, reason, and excerpt line takes its own line beside the title",
  );

  assert.equal(declared(FEED_SOURCE, "color"), "var(--b-ink-muted)");
  assert.equal(declared(FEED_SOURCE, "font-size"), "var(--b-step-0)");
  assert.equal(declared(LIBRARY_SOURCE, "color"), "var(--b-ink-muted)");
});

const SCREEN_MAX_PX = 320;
const WIDTH_PROPERTIES = new Set(["width", "min-width", "min-inline-size", "flex-basis"]);

test("keeps every fixed width and minimum track within a 320px screen", () => {
  const airy = themeToCssVariablesRescript(
    tokensWith((tokens) => (tokens.spacing.scale = "airy")),
  );
  const offenders = [];
  for (const rule of rules) {
    for (const [name, value] of rule.declarations) {
      const minimums = [];
      if (WIDTH_PROPERTIES.has(name)) minimums.push(value);
      if (name === "grid-template-columns") {
        minimums.push(...[...value.matchAll(/minmax\(([^,]+),/g)].map(([, min]) => min));
      }
      for (const minimum of minimums) {
        const literal = minimum.match(/^(?:min\()?([\d.]+(?:px|rem))/);
        if (literal) {
          const px = literal[1].endsWith("rem") ? parseFloat(literal[1]) * 16 : parseFloat(literal[1]);
          if (px > SCREEN_MAX_PX) offenders.push(`${rule.selectors.join(", ")} { ${name}: ${value} }`);
        } else if (minimum.includes("var(") && !minimum.includes("%")) {
          const px = resolvedPixels(rule.selectors[0], name, airy);
          if (px > SCREEN_MAX_PX) offenders.push(`${rule.selectors.join(", ")} { ${name}: ${value} }`);
        }
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test("lets long titles, links, and addresses wrap instead of pushing the room sideways", () => {
  assert.equal(declared(ROOT, "overflow-wrap"), "anywhere");
  assert.doesNotMatch(css, /white-space:\s*nowrap/);
});

test("stacks the two-field rows into one column on a narrow screen", () => {
  const narrow = css.match(/@media \(max-width: 40rem\) \{([\s\S]*?)\n\}/);
  assert.ok(narrow, "a width-based media query must exist");
  assert.match(narrow[1], /\.theme-field,\s*\.agent-profile-field\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\);/);
});

test("hard-codes no font size, colour, or spacing that the theme could set", () => {
  const themed = [
    ROOT,
    "body",
    TITLE,
    TAGLINE,
    SECTION_HEADING,
    FEED_ENTRY_HEADING,
    LIBRARY_ENTRY_HEADING,
    FEED_ENTRY_LABEL,
    LIBRARY_ENTRY_LABEL,
    FEED_ROW,
    LIBRARY_ROW,
    SECTION,
  ];
  for (const selector of themed) {
    const matching = rules.filter((rule) => rule.selectors.includes(selector));
    assert.ok(matching.length > 0, `${selector} has no rule`);
    for (const { declarations } of matching) {
      for (const [name, value] of declarations) {
        assert.doesNotMatch(
          value,
          /\d(?:\.\d+)?(?:px|rem|em|ch|%)\b|#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i,
          `${selector} { ${name}: ${value} } hard-codes a value`,
        );
      }
    }
  }
});

const PAGE = "#root[data-fuzzypillow-theme]::before";

test("paints the theme's background behind the whole page, not only the column", () => {
  assert.equal(declared(PAGE, "background-color"), "var(--b-background)");
  assert.equal(declared(PAGE, "position"), "fixed");
  assert.equal(declared(PAGE, "inset"), "0");
  assert.equal(declared(PAGE, "z-index"), "-1");

  for (const selector of ["html", "body"]) {
    const painted = rules.filter(
      (rule) =>
        rule.selectors.includes(selector) &&
        (rule.declarations.has("background") || rule.declarations.has("background-color")),
    );
    assert.equal(painted.length, 0, `${selector} must not paint its own background`);
  }

  for (const rule of rules) {
    for (const property of ["background", "background-color"]) {
      if (!rule.declarations.has(property)) continue;
      assert.match(
        rule.declarations.get(property),
        /^var\(--b-[\w-]+\)$/,
        `${rule.selectors.join(", ")} paints a colour outside the theme`,
      );
    }
  }
});

test("the painted page behind the column follows a published background colour", () => {
  const preset = themeToCssVariablesRescript(presetTokensRescript());
  const published = themeToCssVariablesRescript(
    tokensWith((tokens) => (tokens.palette.background = "#0F2A3C")),
  );
  const page = (variables) => substitute(declared(PAGE, "background-color"), variables);
  const column = (variables) =>
    substitute(declared("[data-fuzzypillow-theme]", "background-color"), variables);

  assert.equal(page(preset), preset["--b-background"]);
  assert.equal(page(published), "#0F2A3C");
  assert.equal(page(published), column(published));
  assert.notEqual(page(preset), page(published));
});
