import {
  analyzeThemeContrast as analyzeThemeContrastRescript,
  parseTokens as parseTokensRescript,
  presetTokens as presetTokensRescript,
  shouldApplyPublishedThemeVersion as shouldApplyPublishedThemeVersionRescript,
  themeLimits as themeLimitsRescript,
  themeToCssVariables as themeToCssVariablesRescript,
  validateThemeTokens as validateThemeTokensRescript,
  validateThemeTokensForPublish as validateThemeTokensForPublishRescript,
} from "../lib/es6/src/Rescript/ThemeDomain.res.mjs";

export type ThemeTokensV1 = {
  schemaVersion: 1;
  palette: {
    background: string;
    surface: string;
    ink: string;
    inkMuted: string;
    accent: string;
    accentInk: string;
    rule: string;
    focus: string;
  };
  typography: {
    heading: "geometric" | "grotesque" | "serif" | "mono";
    body: "sans" | "serif" | "mono";
    scaleRatio: 1.125 | 1.2 | 1.25 | 1.333;
    baseFontSizePx: 16 | 17 | 18;
  };
  spacing: {
    scale: "compact" | "normal" | "airy";
    measure: "narrow" | "normal" | "wide";
  };
  border: { weightPx: 1 | 2 | 3 };
  density: "compact" | "comfortable";
  accents: { geometry: "none" | "circle" | "bar" | "quarterArc" };
};

export type TokenIssueCode =
  | "unknown_key"
  | "missing_key"
  | "bad_enum"
  | "bad_number"
  | "bad_color"
  | "bad_schema_version";

export type TokenIssue = { path: string; code: TokenIssueCode };

export type ContrastPairResult = {
  pair: string;
  ratio: number;
  floor: number;
  pass: boolean;
};

export type ValidateTokensResult =
  | { valid: true; warnings: ContrastPairResult[] }
  | { valid: false; errors: TokenIssue[] };

export type ContrastAnalysis = {
  valid: boolean;
  hardPairs: ContrastPairResult[];
  hardFailures: ContrastPairResult[];
  warnings: ContrastPairResult[];
};

export type PublishValidationResult = {
  valid: boolean;
  errors: TokenIssue[];
  warnings: ContrastPairResult[];
  contrastFailures: ContrastPairResult[];
};

export type ThemeCssVariables = Record<string, string>;

const deepFreeze = <Value>(value: Value): Value => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
};

const rescriptLimits = themeLimitsRescript as {
  themeSchemaVersion: number;
  contrastNormalTextMin: number;
  contrastUiMin: number;
  contrastAaaInfo: number;
  maxThemeHistoryItems: number;
};

export const themeLimits = Object.freeze({
  THEME_SCHEMA_VERSION: rescriptLimits.themeSchemaVersion,
  CONTRAST_NORMAL_TEXT_MIN: rescriptLimits.contrastNormalTextMin,
  CONTRAST_UI_MIN: rescriptLimits.contrastUiMin,
  CONTRAST_AAA_INFO: rescriptLimits.contrastAaaInfo,
  MAX_THEME_HISTORY_ITEMS: rescriptLimits.maxThemeHistoryItems,
});

export const shouldApplyPublishedThemeVersion = (
  currentVersionNumber: number | undefined,
  nextVersionNumber: number,
): boolean =>
  shouldApplyPublishedThemeVersionRescript(
    currentVersionNumber === undefined ? 0 : currentVersionNumber,
    nextVersionNumber,
  );

export const PRESET_TOKENS = deepFreeze(
  presetTokensRescript() as ThemeTokensV1,
);

export const normalizeThemeTokens = (
  input: unknown,
): ThemeTokensV1 | null => {
  const parsed = parseTokensRescript(input) as {
    tokens?: ThemeTokensV1;
    issues: TokenIssue[];
  };
  return parsed.tokens ?? null;
};

export const validateThemeTokens = (input: unknown): ValidateTokensResult => {
  const result = validateThemeTokensRescript(input) as {
    valid: boolean;
    errors: TokenIssue[];
    warnings: ContrastPairResult[];
  };
  return result.valid
    ? { valid: true, warnings: result.warnings }
    : { valid: false, errors: result.errors };
};

export const validateThemeTokensForPublish = (
  input: unknown,
): PublishValidationResult =>
  validateThemeTokensForPublishRescript(input) as PublishValidationResult;

export const analyzeThemeContrast = (input: unknown): ContrastAnalysis =>
  analyzeThemeContrastRescript(input) as ContrastAnalysis;

export const themeToCssVariables = (input: unknown): ThemeCssVariables =>
  themeToCssVariablesRescript(input) as unknown as ThemeCssVariables;
