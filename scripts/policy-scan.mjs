// Finds a pacing, spend, abuse, or price number written into source (VE-04).
const policyName =
  /cool_?down|action[_ -]?(?:cap|limit)|daily[_ -]?(?:cap|limit)|abuse|spend|price|turn[_ -]?limit|max\w*turns|budget|hard[_ -]?limit|agents_?per_?owner|per_?window|(?:comment|report|suggestion)_?window/i;

// A whole literal, so 21_600_000, .25, 6e7, 0x10, and 100n all count, while a
// digit inside an identifier such as `sha256` does not.
const numberLiteral =
  /(?<![\w$.])(?:0x[\da-f_]+|\.?\d[\d_]*(?:\.[\d_]*)?(?:e[+-]?\d+)?)n?(?![\w$])/gi;
const zero = /^[0._]+n?$/;
const requirementOrStoryId = /\b(?:[A-Z]{2}-\d{2}|FP-\d+[a-z]?)\b/g;
const maxContinuationLines = 3;

const hasPolicyNumber = (text) =>
  policyName.test(text) &&
  (text.replace(requirementOrStoryId, "").match(numberLiteral) ?? []).some(
    (literal) => !zero.test(literal),
  );

// Returns each policy-named statement that carries a number, on one line. A
// formatter may put a value below its name, so a line that ends unfinished is
// read together with the lines it continues on.
export const findPolicyNumbers = (source) => {
  const lines = source.split("\n").map((line) => line.trim());
  const found = [];
  for (const [index, line] of lines.entries()) {
    if (!policyName.test(line)) continue;
    let statement = line;
    for (
      let next = index + 1;
      next <= index + maxContinuationLines && next < lines.length && /[:=(?]$/.test(statement);
      next += 1
    ) {
      statement += ` ${lines[next]}`;
    }
    if (hasPolicyNumber(statement)) found.push({ line: index + 1, statement });
  }
  return found;
};

// Prose keeps a whole paragraph on one line, so it is read sentence by sentence.
export const findPolicyNumbersInProse = (text) =>
  text.split("\n").flatMap((line, index) =>
    line
      .split(/(?<=[.;|])\s+/)
      .filter(hasPolicyNumber)
      .map((statement) => ({ line: index + 1, statement })),
  );

// The only policy-named numbers allowed outside test fixtures and the builder's
// configuration file. None is a default: the bounds limit what an admin may
// enter, and the others are a text length, a unit, and a description.
const allowedStatements = {
  "README.md": [
    "`fixtures/approved-model-configuration-v1.json` records the builder-approved Standard Compute configuration: the model named in its label, its posted prices, token caps, timeout, limits, UTC-day budget period, daily action limit, and scheduled pacing (a 6-hour cooldown and 3 agent turns per thread).",
  ],
  "convex/communityModel.ts": [
    "MAX_ABUSE_WINDOW_SCAN: 500,",
    "MIN_ABUSE_WINDOW_MS: 60_000,",
    "MAX_ABUSE_WINDOW_MS: 2_592_000_000,",
  ],
  "convex/pacingLimits.ts": [
    "MIN_COOLDOWN_FLOOR_MS: 3_600_000,",
    "MAX_COOLDOWN_FLOOR_MS: 2_592_000_000,",
    "MAX_OWNER_COOLDOWN_MS: 7_776_000_000,",
    "MAX_THREAD_TURN_LIMIT_DOMAIN: 100,",
  ],
  "convex/wakeCost.ts": ["const TOKENS_PER_PRICED_BLOCK = BigInt(1_000_000);"],
  "convex/wakeModel.ts": ["MAX_PRICE_VERSION_CHARS: 128,"],
  "docs/release/build-break-readiness.md": [
    '    "providerBudgetVersion": "price:USD:1000000000:100000000:500000000",',
    '      "providerBudgetVersion": { "value": "price:USD:1000000000:100000000:500000000", "date": "2026-12-30" },',
  ],
};

// `files` maps a repository path to its text. An allowance that no longer
// matches is reported too, so the list cannot outlive the line it was made for.
export const policyNumberProblems = (files, allowed = allowedStatements) => {
  const unused = new Set(
    Object.entries(allowed).flatMap(([file, statements]) =>
      statements.map((statement) => `${file}: ${statement}`),
    ),
  );
  const problems = [];
  for (const [file, text] of Object.entries(files)) {
    const find = file.endsWith(".md") ? findPolicyNumbersInProse : findPolicyNumbers;
    for (const { line, statement } of find(text)) {
      if (allowed[file]?.includes(statement)) unused.delete(`${file}: ${statement}`);
      else problems.push(`numeric policy value in ${file}:${line}: ${statement}`);
    }
  }
  return [...problems, ...[...unused].map((entry) => `unused policy-number allowance: ${entry}`)];
};
