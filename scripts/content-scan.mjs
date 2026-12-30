// The three source inspections of spec 10: every published text argument is
// registered (SM-01), untrusted text reaches a prompt only through the fence
// (SM-02), and nothing that runs in the background deletes content (SM-08).
import ts from "typescript";

// Published arguments that hold free text, with their name in SM-01's registry.
const textArguments = {
  "agentBrowser:createAgent.displayName": "displayName",
  "agentBrowser:createAgent.findMe": "findMe",
  "agentBrowser:createAgent.advancedPersonality": "advancedPersonality",
  "agentBrowser:updateAgent.displayName": "displayName",
  "agentBrowser:updateAgent.findMe": "findMe",
  "agentBrowser:updateAgent.advancedPersonality": "advancedPersonality",
  "moderationBrowser:requireRename.note": "moderation.note",
  "moderationBrowser:reviewReport.resolutionNote": "resolutionNote",
  "reportBrowser:submitReport.note": "note",
  "shelfBrowser:withdrawSource.sourceName": "sourceName",
  "suggestionBrowser:reviewSuggestion.reviewNote": "reviewNote",
  "suggestionBrowser:submitSuggestion.note": "note",
  "wakeAdminBrowser:configureModel.providerLabel": "providerLabel",
  "wakeAdminBrowser:markCallUsageUnknown.resolutionNote": "resolutionNote",
  "wakeAdminBrowser:reconcileUnknownUsage.resolutionNote": "resolutionNote",
  "workosAuth:createHumanComment.body": "body",
};

// Ids, page positions, numbers, and flags. Their validators are loose only so
// that the handler can answer a malformed value with its own error.
const closedNames = [
  "active", "actualUnits", "agentId", "approvedArticleId", "articleId",
  "commentId", "commentIds", "commentWindowMs", "cursor", "dailyActionLimit",
  "hardLimitUnits", "limit", "maxAgentsPerOwner", "maxCommentsPerWindow",
  "maxReportsPerWindow", "maxSuggestionsPerWindow", "newSubjectId",
  "oldSubjectId", "paused", "postId", "reportId", "reportWindowMs",
  "requestKey", "reservationId", "runId", "subjectId", "suggestionId",
  "suggestionWindowMs", "targetAgentId", "targetType", "targetVersionNumber",
];

// Fixed choices, validated tokens, and sign-in values whose names alone could
// also mean text, so each is allowed in its own function only.
const closedArguments = [
  "adminThemes:saveThemeDraft.tokens",
  "moderationBrowser:reviewReport.action",
  "moderationBrowser:reviewReport.disposition",
  "reportBrowser:submitReport.reason",
  "shelfBrowser:withdraw.reason",
  "shelfBrowser:withdrawSource.reason",
  "suggestionBrowser:reviewSuggestion.decision",
  "suggestionBrowser:submitSuggestion.submittedUrl",
  "suggestionBrowser:suggestionQueue.status",
  "wakeAdminBrowser:adminRunQueue.state",
  "wakeAdminBrowser:adminRunQueue.trigger",
  "wakeAdminBrowser:configureModel.currency",
  "wakeAdminBrowser:reconcileUnknownUsage.decision",
  "wakeAdminBrowser:setUsageAccountLimit.reason",
  "wakeAdminBrowser:setUsageAccountLimit.scope",
  "workosAuth:createWorkOsSignInAction.redirectUri",
  "workosAuth:createWorkOsSignupUrlAction.codeChallenge",
  "workosAuth:createWorkOsSignupUrlAction.redirectUri",
  "workosAuth:createWorkOsSignupUrlAction.state",
  "workosAuth:exchangeWorkOsSessionAction.code",
  "workosAuth:exchangeWorkOsSessionAction.codeVerifier",
  "workosAuth:refreshWorkOsSessionAction.refreshToken",
];

const argumentLists = { textArguments, closedNames, closedArguments };

export const registeredTextFields = (safetySpec) => {
  const list = /^- \*\*SM-01 [^\n]*?free-text fields is: (.*?) Every one is /m.exec(safetySpec)?.[1];
  if (!list) throw new Error("spec 10 has no SM-01 field list");
  return new Set([...list.matchAll(/`([^`]+)`/g)].map(([, name]) => name));
};

// Paths of the arguments whose validator would accept free text.
const looseArguments = (validator, path = "") => {
  switch (validator.type) {
    case "any":
    case "string":
      return [path];
    case "object":
      return Object.entries(validator.value).flatMap(([name, { fieldType }]) =>
        looseArguments(fieldType, path ? `${path}.${name}` : name),
      );
    case "array":
      return looseArguments(validator.value, `${path}[]`);
    case "record":
      return [`${path}{}`];
    case "union":
      return [...new Set(validator.value.flatMap((member) => looseArguments(member, path)))];
    default:
      return [];
  }
};

// `functions` maps "module:name" to the exported argument validator of every
// public function. An entry that no longer matches an argument is reported too.
export const textArgumentProblems = (functions, registry, lists = argumentLists) => {
  const problems = [];
  const unused = new Set([
    ...Object.keys(lists.textArguments),
    ...lists.closedNames,
    ...lists.closedArguments,
  ]);
  for (const [name, validator] of Object.entries(functions)) {
    for (const path of looseArguments(validator)) {
      const argument = `${name}.${path}`;
      if (path === "") {
        problems.push(`${name} accepts any arguments, so its fields cannot be checked`);
      } else if (Object.hasOwn(lists.textArguments, argument)) {
        unused.delete(argument);
        const field = lists.textArguments[argument];
        if (!registry.has(field)) problems.push(`${argument} holds ${field}, which SM-01 does not list`);
      } else if (lists.closedArguments.includes(argument)) unused.delete(argument);
      else if (lists.closedNames.includes(path)) unused.delete(path);
      else problems.push(`${argument} may hold text that SM-01 does not list`);
    }
  }
  return [...problems, ...[...unused].map((entry) => `unused argument entry: ${entry}`)];
};

const promptModules = ["src/Rescript/WakePrompt.res", "src/Rescript/WakeMixedPrompt.res"];
const promptBoundary = "convex/wakePrompt.ts";
const untrustedField =
  "(?:title|domain|sourceName|excerpt|reason|displayName|body|findMe|advancedPersonality|tasteControls)";
const promptHelpers = new Set([
  "AgentProfileDomain", "Array", "Dict", "Int", "JSON", "JsError", "Pacing", "String", "WakePrompt",
]);

// Every line of the Convex boundary that may name a prompt. Its text comes from
// the assembler, and nothing is added to it on the way to the provider.
const promptStatements = {
  "convex/modelProvider.ts": ["prompt: string;", "request.prompt.length > 0 &&"],
  "convex/standardComputeTransport.ts": ['messages: [{ role: "user", content: request.prompt }],'],
  "convex/wakeBrowser.ts": ["prompt: v.string(),"],
  "convex/wakeOnce.ts": ["prompt: assembly.prompt,"],
  "convex/wakePrompt.ts": ["prompt: string;"],
  "convex/wakeReservation.ts": [
    '"Failed — the wake prompt did not fit the size limit";',
    "const prompt = await assembleRunPrompt(",
    'if (prompt.outcome === "prompt_overbound") return fail("prompt_overbound");',
    'if (prompt.outcome === "nothing_to_offer") {',
  ],
};

const lineOf = (text, index) => text.slice(0, index).split("\n").length;
const blank = (text) => text.replace(/[^\n]/g, " ");
const withoutComments = (text) =>
  text.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/(^|\s)\/\/.*$/gm, blank);

// ReScript keeps JSON apart from text, and only `JSON.stringify` turns one into
// the other. So text is fenced when each untrusted field is read straight into
// JSON and `fence` holds the only `JSON.stringify`.
const promptModuleProblems = (file, source) => {
  const text = withoutComments(source).replace(/"(?:[^"\\\n]|\\.)*"/g, '""');
  const problems = [];
  const report = (index, message) => problems.push(`${file}:${lineOf(text, index)} ${message}`);

  for (const match of text.matchAll(new RegExp(`([\\w.]*)\\.${untrustedField}\\b`, "g"))) {
    if (match[1] === "AgentProfileDomain") continue;
    const before = text.slice(0, match.index);
    const after = text.slice(match.index + match[0].length);
    const encoded =
      (/JSON\.Encode\.string\($/.test(before) && after.startsWith(")")) ||
      (/JSON\.Encode\.string\(AgentProfileDomain\.tasteSummary\($/.test(before) &&
        after.startsWith("))"));
    if (encoded || /^ != ""/.test(after)) continue;
    const arms = /\bswitch $/.test(before) && /^ \{\n([\s\S]*?)\n\s*\}/.exec(after)?.[1];
    const isEncodedOption =
      arms &&
      arms.split(/^\s*\| /m).filter((arm) => arm.trim()).every((arm) => {
        const [, name, result] = /^Some\((\w+)\) =>([\s\S]*)$/.exec(arm) ?? [];
        if (name === undefined) return /^None =>/.test(arm);
        const rest = result.replaceAll(`JSON.Encode.string(${name})`, "");
        return !new RegExp(`\\b${name}\\b`).test(rest);
      });
    if (!isEncodedOption) report(match.index, `reads ${match[0]} outside the fence`);
  }
  const unpacked = new RegExp(`\\b${untrustedField}\\b`);
  for (const match of text.matchAll(/\{(?:[^{}=]|\{[^{}=]*\})*\}\)*\s*=/g)) {
    if (unpacked.test(match[0])) report(match.index, "unpacks an untrusted field outside the fence");
  }
  for (const match of text.matchAll(/(?<![\w.])([A-Z]\w*)\.(?=\w)/g)) {
    if (!promptHelpers.has(match[1])) report(match.index, `uses ${match[1]} to build a prompt`);
  }
  for (const match of text.matchAll(/%%?raw|\bexternal\b|\bopen\b|\binclude\b|JSON\.Decode/g)) {
    report(match.index, `uses ${match[0]}, which hides text from this scan`);
  }
  const fence = /^let fence = [\s\S]*?^\}$/m.exec(text);
  for (const match of text.matchAll(/JSON\.stringify\w*/g)) {
    const isFenced =
      fence && match.index > fence.index && match.index < fence.index + fence[0].length;
    if (!isFenced) report(match.index, "turns JSON into text outside the fence");
  }
  return problems;
};

// `files` maps a repository path to its text, for `convex/` and `src/Rescript/`.
export const promptFenceProblems = (files) => {
  const problems = promptModules.flatMap((file) =>
    files[file] === undefined ? [`${file} is missing`] : promptModuleProblems(file, files[file]),
  );
  for (const [file, source] of Object.entries(files)) {
    if (promptModules.includes(file)) continue;
    const text = withoutComments(source);
    if (file !== promptBoundary && /\bWake(?:Mixed)?Prompt\b(?:\.res\.mjs|\.)/.test(text)) {
      problems.push(`${file} uses the prompt modules without ${promptBoundary}`);
    }
    if (!file.startsWith("convex/")) continue;
    for (const [index, line] of text.split("\n").entries()) {
      if (/\bprompt\b/.test(line) && !promptStatements[file]?.includes(line.trim())) {
        problems.push(`${file}:${index + 1} handles a prompt outside the assembler: ${line.trim()}`);
      }
    }
  }
  return problems;
};

const cronMethods = new Set(["interval", "hourly", "daily", "weekly", "monthly", "cron"]);
const schedulerMethods = new Set(["runAfter", "runAt"]);
const deletionFields = new Set(["deletedAt", "deletionReason", "withdrawnAt", "withdrawalReason"]);
const contentFields = new Set([
  "title", "excerpt", "reason", "body", "findMe", "advancedPersonality", "displayName",
  "authorDisplayHandle", "note",
]);

const walk = (node, visit) => {
  if (ts.isTypeNode(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return;
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
};

const erasesContent = (node) => {
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const { name, expression } = node.expression;
    return name.text === "delete" && /(?:^|\.)db$/.test(expression.getText());
  }
  if (ts.isShorthandPropertyAssignment(node)) return deletionFields.has(node.name.text);
  if (!ts.isPropertyAssignment(node)) return false;
  const name = node.name.getText();
  const value = node.initializer.getText();
  return (
    (deletionFields.has(name) && value !== "undefined") ||
    (contentFields.has(name) && /^""(?: as const)?$/.test(value))
  );
};

const parseModule = (file, text) => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const imports = new Map();
  // Packages and compiled ReScript never receive `ctx`, so the walk ends there.
  const external = new Set();
  const declarations = new Map([["*", []]]);
  for (const statement of source.statements) {
    const from = statement.moduleSpecifier?.text;
    if (from !== undefined) {
      const clause = ts.isImportDeclaration(statement) ? statement.importClause : statement;
      const bindings = clause?.namedBindings ?? clause?.exportClause;
      if (clause?.isTypeOnly) continue;
      if (!from.startsWith("./")) {
        for (const { name } of bindings?.elements ?? []) external.add(name.text);
        continue;
      }
      for (const element of bindings?.elements ?? []) {
        if (element.isTypeOnly) continue;
        imports.set(element.name.text, { from: from.slice(2), name: (element.propertyName ?? element.name).text });
      }
      // A default import names the module's own `export default` statement.
      if (clause?.name) imports.set(clause.name.text, { from: from.slice(2), name: "*" });
      else if (!bindings?.elements) imports.set("*", { from: from.slice(2) });
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        declarations.set(declaration.name.getText(), [declaration]);
      }
    } else if (statement.name) declarations.set(statement.name.text, [statement]);
    else declarations.get("*").push(statement);
  }
  return { source, imports, external, declarations };
};

// Follows every cron and scheduled call through the functions it can run and
// reports any that erases content. `files` maps a `convex/` path to its text.
export const backgroundDeletionProblems = (files) => {
  const modules = new Map(
    Object.entries(files).map(([file, text]) => [
      file.replace(/^convex\/|\.ts$/g, ""),
      parseModule(file, text),
    ]),
  );
  const problems = [];

  // The declaration behind an imported name, through any re-export of it.
  const resolve = ({ from, name }) => {
    const target = modules.get(from);
    if (target?.declarations.has(name)) return `${from}:${name}`;
    if (target?.imports.has(name)) return resolve(target.imports.get(name));
    return target?.external.has(name) ? "external" : undefined;
  };

  const referencesOf = (nodes, module) => {
    const found = { functions: new Set(), declarations: new Set() };
    const { imports, declarations } = modules.get(module);
    const visit = (node) => {
      const reference =
        (ts.isStringLiteralLike(node) && /^(\w+):(\w+)$/.exec(node.text)) ||
        (ts.isPropertyAccessExpression(node) && /^(?:internal|api)\.(\w+)\.(\w+)$/.exec(node.getText()));
      if (reference && modules.get(reference[1])?.declarations.has(reference[2])) {
        found.functions.add(`${reference[1]}:${reference[2]}`);
      }
      if (!ts.isIdentifier(node)) return;
      const { parent, text } = node;
      if (ts.isPropertyAccessExpression(parent) && parent.name === node) return;
      if (ts.isPropertyAssignment(parent) && parent.name === node) return;
      if (declarations.has(text)) found.declarations.add(`${module}:${text}`);
      const imported = imports.get(text);
      if (!imported) return;
      const key = resolve(imported);
      if (key === undefined) {
        problems.push(`convex/${module}.ts imports ${text}, which this scan cannot follow`);
      } else if (key !== "external") found.declarations.add(key);
    };
    for (const node of nodes) walk(node, visit);
    return found;
  };
  const nodesOf = (key) => {
    const [module, name] = key.split(":");
    return [modules.get(module).declarations.get(name), module];
  };

  const roots = new Set();
  for (const [module, { source, imports }] of modules) {
    if (imports.has("*")) problems.push(`convex/${module}.ts has an import this scan cannot follow`);
    walk(source, (node) => {
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
      const method = node.expression.name.text;
      const isCron = module === "crons" && cronMethods.has(method);
      if (!isCron && !schedulerMethods.has(method)) return;
      const target = node.arguments[isCron ? 2 : 1];
      const { functions, declarations } = referencesOf(target ? [target] : [], module);
      for (const key of declarations) {
        for (const name of referencesOf(...nodesOf(key)).functions) functions.add(name);
      }
      if (functions.size === 0) {
        problems.push(
          `convex/${module}.ts:${lineOf(source.text, node.getStart())} schedules a function this scan cannot follow`,
        );
      }
      for (const name of functions) roots.add(name);
    });
  }

  const cameFrom = new Map([...roots].map((root) => [root, undefined]));
  for (const key of cameFrom.keys()) {
    const [nodes, module] = nodesOf(key);
    let erases = false;
    for (const node of nodes) walk(node, (child) => { erases ||= erasesContent(child); });
    if (erases) {
      const chain = [];
      for (let step = key; step !== undefined; step = cameFrom.get(step)) chain.unshift(step);
      problems.push(`a background function deletes content: ${chain.join(" > ")}`);
    }
    const { functions, declarations } = referencesOf(nodes, module);
    for (const next of [...functions, ...declarations]) {
      if (!cameFrom.has(next)) cameFrom.set(next, key);
    }
  }
  return { roots: [...roots].sort(), reached: [...cameFrom.keys()], problems: [...new Set(problems)] };
};
