// Finds which Build Break partners the checked-in source and configuration
// really use (BR-02), and compares them with the log's `Partner stack`. It only
// reads, never opens an `.env` file, and reports partners without choosing one.
import { spawnSync } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { readBuildBreakContract } from "./build-break-contract.mjs";
import { logPath, readLogField } from "./build-log.mjs";

const codeFile = /\.[cm]?[jt]sx?$/;
const configFile = /\.(?:json|ya?ml|toml|properties)$|\.config\.[cm]?[jt]s$/;
const workflowFile = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const isCode = (file) =>
  codeFile.test(file) &&
  !/\.(?:test|spec|d)\.[cm]?[jt]sx?$/.test(file) &&
  !/(?:^|\/)(?:\.[^/]*|tests?|__tests__|docs|specs|fixtures|node_modules|_generated)\//.test(file);

const compiledPath = (file) => `lib/es6/${file.replace(/\.res$/, ".res.mjs")}`;
const sourcePath = (file) => file.replace(/^lib\/es6\/(.+\.res)\.mjs$/, "$1");

const segments = (name) => name.toLowerCase().split(/[^a-z0-9]+/);

// Only a tool's own dot folder counts as configuration. A source folder such as
// `convex/` is judged by its code. Agent folders are never a partner signal.
const isPartnerConfig = (file, { id, signals }) =>
  configFile.test(file) &&
  (signals.files.some((signal) =>
    signal.endsWith("/") ? signal.startsWith(".") && file.startsWith(signal) : file === signal,
  ) ||
    (!file.includes("/") && !file.startsWith(".") && segments(file).includes(id)));

const isBlank = (text) =>
  ["", "{}", "[]"].includes(
    text
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*(?:#|\/\/).*$/gm, "")
      .replace(/^\s*export default\b/m, "")
      .replace(/[\s;]/g, ""),
  );

const calleeName = (call) => {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  return ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
};
const isCall = (node) => ts.isCallExpression(node) || ts.isNewExpression(node);

const isReference = (node) => {
  const { parent } = node;
  if (ts.isShorthandPropertyAssignment(parent)) return true;
  return parent.name !== node && parent.propertyName !== node;
};

// Merely mentioning or logging an import is not using it.
const isCalled = (node) => {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (isCall(parent)) return !/^console\b/.test(parent.expression.getText());
    if (
      ts.isTaggedTemplateExpression(parent) ||
      ts.isJsxOpeningLikeElement(parent) ||
      ts.isHeritageClause(parent)
    ) {
      return true;
    }
    if (ts.isStatement(parent) || ts.isFunctionLike(parent)) return false;
  }
  return false;
};

const bindingNames = (name) =>
  ts.isIdentifier(name)
    ? [name.text]
    : name.elements.flatMap((element) => (element.name ? bindingNames(element.name) : []));

const runsOnLoad = (node) =>
  isCall(node) || (!ts.isFunctionLike(node) && Boolean(ts.forEachChild(node, runsOnLoad)));

const readUnit = (statement, names, isEager) => {
  const unit = { names, isEager, references: [], dynamicImports: [], fetches: [] };
  const visit = (node) => {
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
    if (ts.isHeritageClause(node) && node.token === ts.SyntaxKind.ImplementsKeyword) return;
    if (ts.isIfStatement(node) && node.expression.kind === ts.SyntaxKind.FalseKeyword) {
      if (node.elseStatement) visit(node.elseStatement);
      return;
    }
    if (isCall(node)) {
      const [first] = node.arguments ?? [];
      const isImport =
        node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText() === "require";
      if (isImport && first && ts.isStringLiteralLike(first)) unit.dynamicImports.push(first.text);
      if (first && /^fetch(?:Fn|Impl)?$/.test(calleeName(node))) unit.fetches.push(first);
    }
    if (ts.isIdentifier(node) && isReference(node)) {
      const { parent } = node;
      const isBase = ts.isPropertyAccessExpression(parent) && parent.expression === node;
      unit.references.push({
        name: node.text,
        member: isBase ? parent.name.text : null,
        isCalled: isCalled(node),
        isRegistered: isCall(parent) && parent.arguments?.[0] === node && calleeName(parent) === "use",
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(statement);
  return unit;
};

const parseModule = (file, text) => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const module = { file, imports: new Map(), exports: new Map(), stars: [], loads: [], units: [], constants: new Map() };
  const collectConstants = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      module.constants.set(node.name.text, [...(module.constants.get(node.name.text) ?? []), node.initializer]);
    }
    ts.forEachChild(node, collectConstants);
  };
  collectConstants(source);

  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const specifier = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      if (clause?.isTypeOnly) continue;
      const bindings = clause?.namedBindings;
      const named = bindings && ts.isNamedImports(bindings) ? bindings.elements : [];
      const values = named.filter((element) => !element.isTypeOnly);
      if (clause && !clause.name && named.length > 0 && values.length === 0) continue;
      module.loads.push(specifier);
      if (clause?.name) module.imports.set(clause.name.text, { specifier, name: "default" });
      if (bindings && ts.isNamespaceImport(bindings)) {
        module.imports.set(bindings.name.text, { specifier, name: "*" });
      }
      for (const { name, propertyName } of values) {
        module.imports.set(name.text, { specifier, name: (propertyName ?? name).text });
      }
    } else if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) continue;
      const specifier = statement.moduleSpecifier?.text;
      if (specifier) module.loads.push(specifier);
      if (!statement.exportClause) module.stars.push(specifier);
      else if (ts.isNamespaceExport(statement.exportClause)) {
        module.exports.set(statement.exportClause.name.text, { specifier, name: "*" });
      } else {
        for (const { name, propertyName, isTypeOnly } of statement.exportClause.elements) {
          if (!isTypeOnly) module.exports.set(name.text, { specifier, name: (propertyName ?? name).text });
        }
      }
    } else {
      const modifiers = statement.modifiers?.map(({ kind }) => kind) ?? [];
      const isDefault = ts.isExportAssignment(statement) || modifiers.includes(ts.SyntaxKind.DefaultKeyword);
      const isVariable = ts.isVariableStatement(statement);
      const names = isVariable
        ? statement.declarationList.declarations.flatMap(({ name }) => bindingNames(name))
        : statement.name?.text
          ? [statement.name.text]
          : [];
      if (modifiers.includes(ts.SyntaxKind.ExportKeyword)) {
        for (const name of names) module.exports.set(name, { name });
      }
      if (isDefault) {
        names.push("default");
        module.exports.set("default", { name: "default" });
      }
      const isDeclaration = isDefault || ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement);
      const isEager = isVariable ? runsOnLoad(statement) : !isDeclaration;
      module.units.push(readUnit(statement, names, isEager));
      // Convex deploys every exported query, mutation, and action.
      module.isConvexFunctionFile ||=
        isVariable &&
        modifiers.includes(ts.SyntaxKind.ExportKeyword) &&
        statement.declarationList.declarations.some(
          ({ initializer }) =>
            initializer && isCall(initializer) && /(?:query|mutation|action)(?:Generic)?$/i.test(calleeName(initializer)),
        );
    }
  }
  return module;
};

const createGraph = (files) => {
  const parsed = new Map();
  const missingBuilds = new Set();
  const moduleAt = (file) => {
    if (!files.has(file) || !codeFile.test(file)) return null;
    if (!parsed.has(file)) parsed.set(file, parseModule(file, files.get(file)));
    return parsed.get(file);
  };
  const resolve = (from, specifier) => {
    const base = path.posix.join(path.posix.dirname(from), specifier);
    const stem = base.replace(/\.[cm]?jsx?$/, "");
    const extensions = [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs", ".cjs"];
    const found = [
      base,
      ...extensions.map((extension) => base + extension),
      ...extensions.map((extension) => stem + extension),
      ...extensions.map((extension) => `${base}/index${extension}`),
    ].find((file) => files.has(file));
    if (!found && base.endsWith(".res.mjs")) missingBuilds.add(sourcePath(base));
    return moduleAt(found);
  };

  // Follows code from the entries, one top-level declaration at a time, so an
  // import inside a function nobody calls does not count.
  const trace = (entries) => {
    const uses = { imports: [], components: [], urls: [] };
    const loaded = new Set();
    const live = new Set();
    const isRelative = (specifier) => specifier.startsWith(".");

    const recordPackage = (module, specifier, reference) => {
      const file = sourcePath(module.file);
      if (/\/convex\.config(?:\.[cm]?js)?$/.test(specifier)) {
        const isRegistration = /^convex\/(?:.+\/)?convex\.config\.[jt]s$/.test(file) && module.exports.has("default");
        if (reference.isRegistered && isRegistration) uses.components.push({ specifier, file });
      } else if (reference.isCalled) uses.imports.push({ specifier, file });
    };
    const activateFrom = (module, { specifier, name }, reference) => {
      if (!isRelative(specifier)) return recordPackage(module, specifier, reference);
      const target = resolve(module.file, specifier);
      if (target) activateExport(target, name === "*" ? (reference.member ?? "*") : name, reference);
    };
    const activateName = (module, reference) => {
      const imported = module.imports.get(reference.name);
      if (imported) return activateFrom(module, imported, reference);
      for (const unit of module.units) if (unit.names.includes(reference.name)) activate(module, unit);
    };
    const visited = new Set();
    const activateExport = (module, name, reference) => {
      const key = [module.file, name, reference.member, reference.isCalled, reference.isRegistered].join("\0");
      if (visited.has(key)) return;
      visited.add(key);
      if (name === "*") {
        for (const exported of module.exports.keys()) activateExport(module, exported, reference);
      }
      const exported = module.exports.get(name);
      if (exported?.specifier) activateFrom(module, exported, reference);
      else if (exported) activateName(module, { ...reference, name: exported.name });
      else for (const specifier of module.stars) activateFrom(module, { specifier, name }, reference);
    };

    // The text of a request's address, following constants to their values.
    const addressText = (module, node, seen = new Set()) => {
      if (seen.has(node)) return "";
      const next = new Set(seen).add(node);
      const read = (child) => addressText(module, child, next);
      if (ts.isStringLiteralLike(node)) return node.text;
      if (ts.isTemplateExpression(node)) {
        return node.head.text + node.templateSpans.map((span) => read(span.expression) + span.literal.text).join("");
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        return read(node.left) + read(node.right);
      }
      if (ts.isIdentifier(node)) {
        if (!isReference(node)) return "";
        const imported = module.imports.get(node.text);
        const owner = imported ? isRelative(imported.specifier) && resolve(module.file, imported.specifier) : module;
        const name = imported ? (owner && owner.exports.get(imported.name)?.name) : node.text;
        const values = (owner && owner.constants.get(name)) || [];
        return values.map((value) => addressText(owner, value, next)).join(" ");
      }
      const parts = [];
      ts.forEachChild(node, (child) => void parts.push(read(child)));
      return parts.filter(Boolean).join(" ");
    };

    const activate = (module, unit) => {
      if (live.has(unit)) return;
      live.add(unit);
      for (const reference of unit.references) activateName(module, reference);
      for (const specifier of unit.dynamicImports) {
        const reference = { member: null, isCalled: true, isRegistered: false };
        if (isRelative(specifier)) load(resolve(module.file, specifier));
        activateFrom(module, { specifier, name: "*" }, reference);
      }
      for (const address of unit.fetches) {
        uses.urls.push({ text: addressText(module, address), file: sourcePath(module.file) });
      }
    };
    const load = (module) => {
      if (!module || loaded.has(module)) return;
      loaded.add(module);
      for (const specifier of module.loads) if (isRelative(specifier)) load(resolve(module.file, specifier));
      for (const unit of module.units) if (unit.isEager) activate(module, unit);
    };
    for (const entry of entries) {
      const module = resolve("", `./${entry}`);
      load(module);
      if (module) activateExport(module, "default", { member: null, isCalled: false, isRegistered: false });
    }
    return uses;
  };
  return { moduleAt, trace, missingBuilds };
};

const runtimeEntries = (files, moduleAt) => {
  const entries = [];
  for (const [file, text] of files) {
    if (file.endsWith(".html")) {
      for (const [, src] of text.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<script\b[^>]*\ssrc=["']([^"']+)["']/g)) {
        if (!/^(?:https?:)?\/\//.test(src)) entries.push(src.replace(/^\.?\//, ""));
      }
    } else if (
      /^convex\/(?:schema|crons|http|auth\.config|convex\.config)\.[jt]s$/.test(file) ||
      (file.startsWith("convex/") && moduleAt(file)?.isConvexFunctionFile)
    ) {
      entries.push(file);
    }
  }
  return entries;
};

// Reads the steps a workflow runs, without steps or jobs switched off.
const workflowSteps = (text) => {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "" && !/^\s*#/.test(line));
  if (!lines.some((line) => /^["']?on["']?:/.test(line))) return [];
  const steps = [];
  let offIndent = Infinity;
  for (let index = 0; index < lines.length; index += 1) {
    const [, space, dash, body] = /^(\s*)(- +)?(.*)$/.exec(lines[index]);
    const indent = space.length + (dash?.length ?? 0);
    if (space.length < offIndent) offIndent = Infinity;
    if (offIndent < Infinity) continue;
    if (dash) steps.push({ indent, uses: [], commands: [], isOff: false });
    const step = steps.at(-1)?.indent === indent ? steps.at(-1) : null;
    if (/^if:\s*(?:false|\$\{\{\s*false\s*\}\})\s*$/.test(body)) {
      if (step) step.isOff = true;
      else offIndent = indent;
    }
    const [, key, value] = /^(uses|run):\s*(.*)$/.exec(body) ?? [];
    if (!key || !step) continue;
    if (key === "uses") step.uses.push(value.replace(/\s+#.*$/, "").replace(/["']/g, ""));
    else if (/^[|>][+-]?\d*$/.test(value)) {
      const block = [];
      while (index + 1 < lines.length && /^\s*/.exec(lines[index + 1])[0].length > indent) {
        index += 1;
        block.push(lines[index].trim());
      }
      step.commands.push(block.join(value.startsWith(">") ? " " : "\n"));
    } else step.commands.push(value.replace(/^(["'])(.*)\1$/, "$2"));
  }
  return steps.filter((step) => !step.isOff);
};

// Splits a shell command into the programs it starts, following package scripts.
const programs = (command, scripts, seen = new Set()) =>
  command
    .replace(/\\\n/g, " ")
    .split(/&&|\|\||[;|\n]/)
    .flatMap((part) => {
      let words = part.trim().split(/\s+/);
      while (/^(?:\w+=.*|sudo)$/.test(words[0] ?? "")) words = words.slice(1);
      const script = /^(?:(?:npm|pnpm|yarn|bun) run (\S+)|(?:npm|pnpm|yarn) (test))\b/.exec(words.join(" "));
      if (script) {
        const name = script[1] ?? script[2];
        if (seen.has(name) || !scripts[name]) return [];
        return programs(scripts[name], scripts, new Set(seen).add(name));
      }
      const runner = /^(?:npx|bunx|pnpx|(?:npm|pnpm) exec|(?:pnpm|yarn) dlx)(?: -\S+)* /.exec(`${words.join(" ")} `);
      if (runner) words = words.slice(runner[0].trim().split(" ").length);
      return words[0] ? [{ name: words[0].replace(/(?<=.)@[^/]*$/, ""), words }] : [];
    });

const nodeScripts = (started) =>
  started
    .filter(({ name }) => name === "node")
    .map(({ words }) => words.slice(1).find((word) => !word.startsWith("-")))
    .filter((word) => word && codeFile.test(word) && isCode(word.replace(/^\.\//, "")));

const packageName = (specifier) => specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");

const createMatchers = ({ id, site, signals }) => {
  const matchesPackage = (name) =>
    signals.packages.length > 0
      ? signals.packages.some((item) => (item.endsWith("/*") ? name.startsWith(item.slice(0, -1)) : name === item))
      : segments(name).includes(id);
  const siteHost = new URL(site).hostname.replace(/^www\./, "");
  const matchesHost = (host, pathname) =>
    signals.hosts.length > 0
      ? signals.hosts.some((signal) => {
          const [signalHost, ...rest] = signal.split("/");
          return host === signalHost && (rest.length === 0 || `${pathname}/`.startsWith(`/${rest.join("/")}/`));
        })
      : (host === siteHost || host.endsWith(`.${siteHost}`)) && !/^(?:www|docs)\./.test(host);
  return {
    matchesPackage,
    matchesUrl: (text) =>
      [...text.matchAll(/https?:\/\/([a-z0-9.-]+)(?::\d+)?(\/[^\s?#"']*)?/gi)].some(([, host, pathname = ""]) =>
        matchesHost(host.toLowerCase(), pathname.replace(/\/$/, "")),
      ),
    matchesProgram: (name) => matchesPackage(name) || segments(name).includes(id),
    matchesAction: (action) =>
      !action.startsWith(".") && segments(action.split("@")[0]).some((part) => part === id || part === `get${id}`),
  };
};

// `files` maps each readable file to its text. Returns every partner with proof,
// in catalog order. `use` separates the running app from build tooling.
export const provePartners = ({ partners, files }) => {
  const manifest = JSON.parse(files.get("package.json") ?? "{}");
  const scripts = manifest.scripts ?? {};
  const dependencies = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
  const workflows = [...files.keys()]
    .filter((file) => workflowFile.test(file))
    .map((file) => {
      const steps = workflowSteps(files.get(file));
      return {
        file,
        actions: steps.flatMap(({ uses }) => uses),
        started: steps.flatMap(({ commands }) => commands.flatMap((command) => programs(command, scripts))),
      };
    });

  const { moduleAt, trace, missingBuilds } = createGraph(files);
  const toolingEntries = [
    ...[...files.keys()].filter((file) => /^[^/]+\.config\.[cm]?[jt]s$/.test(file)),
    ...nodeScripts(Object.values(scripts).flatMap((script) => programs(script, scripts))),
    ...nodeScripts(workflows.flatMap(({ started }) => started)),
  ];
  const traces = [
    ["runtime", trace(runtimeEntries(files, moduleAt))],
    ["tooling", trace(toolingEntries)],
  ];

  const proven = [];
  for (const partner of partners) {
    const matchers = createMatchers(partner);
    const proofs = [];
    const add = (kind, use, found) => {
      const known = new Set(proofs.filter((proof) => proof.kind === kind).flatMap((proof) => proof.files));
      const fresh = [...new Set(found)].filter((file) => !known.has(file)).sort();
      if (fresh.length > 0) proofs.push({ kind, use, files: fresh });
    };
    const filesOf = (uses, matches) => uses.filter(matches).map(({ file }) => file);
    const isPartnerPackage = ({ specifier }) => matchers.matchesPackage(packageName(specifier));
    for (const [use, uses] of traces) {
      add("import", use, filesOf(uses.imports, isPartnerPackage));
      add("component", use, filesOf(uses.components, isPartnerPackage));
      add("api_host", use, filesOf(uses.urls, ({ text }) => matchers.matchesUrl(text)));
    }
    const ci = filesOf(
      workflows,
      ({ actions, started }) =>
        actions.some(matchers.matchesAction) ||
        started.some(
          ({ name, words }) =>
            matchers.matchesProgram(name) || (/^(?:curl|wget)$/.test(name) && matchers.matchesUrl(words.join(" "))),
        ),
    );
    add("ci", "tooling", ci);
    // Configuration for a tool that is neither installed nor run is dead.
    const isInstalled =
      partner.signals.packages.length === 0 || ci.length > 0 || dependencies.some(matchers.matchesPackage);
    if (isInstalled) {
      const configs = [...files.keys()].filter((file) => isPartnerConfig(file, partner) && !isBlank(files.get(file)));
      add("config", "tooling", configs);
    }
    if (proofs.length > 0) proven.push({ id: partner.id, name: partner.name, proofs });
  }
  const problems = [...missingBuilds].sort().map((file) => ({
    code: "missing_build",
    path: file,
    message: "has no compiled output to check; run npm run build:rescript",
  }));
  return { proven, problems };
};

export const comparePartners = ({ partners, proven, claimed }) => {
  const known = new Set(partners.map(({ id }) => id));
  const provenIds = new Set(proven.map(({ id }) => id));
  return {
    unknown: claimed.filter((id) => !known.has(id)),
    unproven: claimed.filter((id) => known.has(id) && !provenIds.has(id)),
    omitted: [...provenIds].filter((id) => !claimed.includes(id)),
  };
};

// Reads only the checked-in files a proof can come from.
export const loadProofFiles = async ({ partners, paths, read }) => {
  const isWanted = (file) =>
    !/(?:^|\/)\.env[^/]*(?:\/|$)/.test(file) &&
    (isCode(file) ||
      file === "package.json" ||
      /^[^/]+\.html$/.test(file) ||
      workflowFile.test(file) ||
      partners.some((partner) => isPartnerConfig(file, partner)));
  const compiled = paths.filter((file) => file.endsWith(".res")).map(compiledPath);
  const files = new Map();
  for (const file of [...paths.filter(isWanted), ...compiled]) {
    const text = await read(file);
    if (text !== null) files.set(file, text);
  }
  return files;
};

// A link could lead to a secret file, so only regular files are opened.
const createRead = (root) => async (file) => {
  const target = path.join(root, file);
  const info = await lstat(target).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return info?.isFile() ? readFile(target, "utf8") : null;
};

export const checkPartnerProof = async (root, read = createRead(root)) => {
  const { contract, problems } = await readBuildBreakContract(root);
  if (problems.length > 0) return { proven: [], problems };
  const listed = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 2 ** 26 });
  if (listed.status !== 0) {
    const message = "is not a Git checkout, so checked-in files are unknown";
    return { proven: [], problems: [{ code: "missing_git", path: ".", message }] };
  }
  const { partners } = contract;
  const paths = [...new Set(listed.stdout.split("\0").filter(Boolean))];
  const result = provePartners({ partners, files: await loadProofFiles({ partners, paths, read }) });

  const log = await read(logPath);
  const field = log === null ? null : readLogField(log, "Partner stack");
  if (!field) {
    const message = log === null ? "does not exist" : "has no Partner stack";
    return { ...result, problems: [...result.problems, { code: "missing_log", path: logPath, message }] };
  }
  const empty = contract.logFormat.fields.find(({ label }) => label === "Partner stack")?.values ?? [];
  const claimed = empty.includes(field.value) ? [] : field.value.split(",").map((id) => id.trim()).filter(Boolean);
  const { unknown, unproven, omitted } = comparePartners({ partners, proven: result.proven, claimed });
  const report = (code, describe) => (id) => ({ code, path: logPath, line: field.line, message: describe(id) });
  return {
    ...result,
    problems: [
      ...result.problems,
      ...unknown.map(report("unknown_partner", () => "lists an id that is not in the installed catalog")),
      ...unproven.map(report("unproven_partner", (id) => `lists ${id}, which no checked-in source or configuration uses`)),
      ...omitted.map(report("omitted_partner", (id) => `omits ${id}, which the repository uses`)),
    ],
  };
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { proven, problems } = await checkPartnerProof(root);
  for (const { id, proofs } of proven) {
    for (const { kind, use, files } of proofs) {
      const rest = files.length > 3 ? `, and ${files.length - 3} more` : "";
      console.log(`${id} ${kind} (${use}): ${files.slice(0, 3).join(", ")}${rest}`);
    }
  }
  if (problems.length > 0) {
    const place = (item) => (item.line ? `${item.path}:${item.line}` : item.path);
    console.error(problems.map((item) => `${place(item)} ${item.code}: ${item.message}`).join("\n"));
    process.exitCode = 1;
  }
}
