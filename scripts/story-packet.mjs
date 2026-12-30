// Builds the context packet for one backlog story: the story, the builder gates,
// and only the spec text its requirement IDs name.
//   node scripts/story-packet.mjs            next eligible story
//   node scripts/story-packet.mjs FP-024c    a named story
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputPath = "logs/ralph/story-packet.md";
const recentProgressLines = 5;
// The build journal grows forever, and one story's entry can be over a thousand
// characters. The packet carries only what a story needs: its own dependency's
// entries and the newest ones, each trimmed to a readable length.
const progressEntryLimit = 600;
const dependencyEntryLimit = 3;

// These stories touch the ledger, scheduling, or account erasure, where a rule
// missing from the packet costs more than reading the whole spec. Stories split
// from them (FP-027a) inherit the rule.
const fullSpecStories = new Set(["FP-027", "FP-031", "FP-034", "FP-037", "FP-038"]);

const prefixes = "PC|SF|DM|IA|CS|FC|TE|AP|WK|SL|SM|VE|BR|DP";
const requirementId = new RegExp(`\\b(?:${prefixes})-\\d{2}\\b`, "g");
const requirementStart = new RegExp(`^(?:- \\*\\*|### )((?:${prefixes})-\\d{2})\\b`);
const alwaysIncluded = /scope|non-goals|exact behavior|boundary|constants|security/i;
// Spec-wide rules bind every story that touches the spec, cited or not.
const specWideRule = /^(?:- \*\*|### )[^—]*—[^:]*(?:invariant|confidentiality)/i;
const neverIncluded = /^(?:purpose|dependencies)/i;

export const expandRequirementIds = (text) => {
  const ids = new Set();
  const chain = new RegExp(
    `\\b(${prefixes})-(\\d{2})\\b((?:(?:/| through )(?:(?:${prefixes})-)?\\d{2}\\b)*)`,
    "g",
  );
  for (const [, firstPrefix, firstNumber, rest] of text.matchAll(chain)) {
    let prefix = firstPrefix;
    let previous = Number(firstNumber);
    const add = (number) => ids.add(`${prefix}-${String(number).padStart(2, "0")}`);
    add(previous);
    for (const [, separator, nextPrefix, digits] of rest.matchAll(
      /(\/| through )(?:([A-Z]{2})-)?(\d{2})/g,
    )) {
      const number = Number(digits);
      if (separator !== "/") {
        if (nextPrefix && nextPrefix !== prefix) {
          throw new Error(`requirement range crosses prefixes: ${prefix} to ${nextPrefix}`);
        }
        for (let value = previous + 1; value < number; value += 1) add(value);
      }
      prefix = nextPrefix ?? prefix;
      previous = number;
      add(number);
    }
  }
  return [...ids].sort();
};

export const parseBacklog = (text) => {
  const stories = [];
  const notes = [];
  for (const [index, line] of text.split("\n").entries()) {
    const story = /^- \[([ x])\] (FP-\d+[a-z]?)\b/.exec(line);
    if (story) {
      const depends = /\*\*Depends on:\*\*([^*]*)/.exec(line)?.[1] ?? "";
      stories.push({
        id: story[2],
        done: story[1] === "x",
        blocked: line.includes("blocked-by: builder decision"),
        depends: depends.match(/FP-\d+[a-z]?/g) ?? [],
        line: index + 1,
        text: line,
      });
    } else if (line.startsWith("- ")) {
      notes.push({ line: index + 1, text: line });
    }
  }
  return { stories, notes };
};

export const eligibleStories = (stories) => {
  const done = new Set(stories.filter((story) => story.done).map((story) => story.id));
  return stories.filter(
    (story) => !story.done && !story.blocked && story.depends.every((id) => done.has(id)),
  );
};

export const parseSections = (text) => {
  const sections = [];
  let parent = "";
  for (const [index, line] of text.split("\n").entries()) {
    const heading = /^(##|###) (.+)$/.exec(line);
    if (heading) {
      if (heading[1] === "##") parent = heading[2];
      sections.push({ title: heading[2], parent, line: index + 1, lines: [line] });
    } else if (sections.length > 0) {
      sections.at(-1).lines.push(line);
    }
  }
  return sections;
};

const mentions = (text, ids) => expandRequirementIds(text).some((id) => ids.has(id));

// A block is one list item, table row, paragraph, or fenced code sample.
const matchingBlocks = (lines, ids) => {
  const blocks = [];
  let fenced = false;
  let blank = true;
  for (const line of lines) {
    const fence = line.startsWith("```");
    if (!fenced && (blank || fence || /^(?:- |\d+\. |\|)/.test(line))) blocks.push([]);
    blocks.at(-1).push(line);
    if (fence) fenced = !fenced;
    blank = !fenced && line.trim() === "";
  }
  const tableHeader = blocks.filter((block) => block[0].startsWith("|")).slice(0, 2);
  const matched = blocks.filter((block) => mentions(block.join("\n"), ids));
  if (matched.some((block) => block[0].startsWith("|"))) {
    return [...new Set([...tableHeader, ...matched])];
  }
  return matched;
};

const requirementText = (text, ids) =>
  parseSections(text)
    .flatMap(({ lines }) =>
      lines[0].startsWith("### ") && requirementStart.test(lines[0])
        ? [lines.join("\n")]
        : lines.filter((line) => requirementStart.test(line)),
    )
    .filter((block) => ids.has(requirementStart.exec(block)[1]))
    .join("\n");

// `tableText` is the story plus its cited requirements; a table named there is
// included even when the spec that defines it is not cited (`cited` false).
export const extractSpec = (text, ids, tableText, cited = true) => {
  const found = new Set();
  const output = [];
  for (const section of parseSections(text)) {
    const body = section.lines.join("\n").trimEnd();
    const headingId = requirementStart.exec(section.lines[0])?.[1];
    const tables = section.title.match(/`([^`]+)`/g) ?? [];
    const namesTable = tables.some((table) => tableText.includes(table));
    let selected = "";
    if (!cited) {
      selected = section.title.startsWith("`") && namesTable ? body : "";
    } else if (headingId) {
      if (ids.has(headingId)) {
        found.add(headingId);
        selected = body;
      }
    } else if (section.lines.some((line) => requirementStart.test(line))) {
      const items = section.lines.filter((line) => {
        const id = requirementStart.exec(line)?.[1];
        return id && (ids.has(id) || specWideRule.test(line));
      });
      for (const item of items) found.add(requirementStart.exec(item)[1]);
      selected = items.length > 0 ? [section.lines[0], ...items].join("\n") : "";
    } else if (neverIncluded.test(section.title)) {
      continue;
    } else if (
      alwaysIncluded.test(section.title) ||
      alwaysIncluded.test(section.parent) ||
      namesTable
    ) {
      selected = body;
    } else {
      const blocks = matchingBlocks(section.lines.slice(1), ids);
      if (blocks.length > 0) {
        selected = [section.lines[0], ...blocks.map((block) => block.join("\n").trimEnd())].join("\n");
      }
    }
    if (selected.trim() !== section.lines[0] && selected !== "") {
      output.push(`<!-- line ${section.line} -->\n${selected}`);
    }
  }
  return { found, text: output.join("\n\n") };
};

const topLevelSection = (text, title) => {
  const start = text.indexOf(`## ${title}\n`);
  if (start === -1) throw new Error(`fix_plan.md has no "${title}" section`);
  const end = text.indexOf("\n## ", start + 1);
  return text.slice(start, end === -1 ? undefined : end).trim();
};

export const buildPacket = ({ backlog, progress, specs, storyId }) => {
  const { stories, notes } = parseBacklog(backlog);
  const eligible = eligibleStories(stories);
  const story = storyId ? stories.find(({ id }) => id === storyId) : eligible[0];
  if (!story) {
    throw new Error(storyId ? `unknown story ${storyId}` : "no eligible story in fix_plan.md");
  }

  const ids = new Set(expandRequirementIds(story.text));
  const missing = new Set(ids);
  const readInFull = fullSpecStories.has(story.id.replace(/[a-z]$/, ""));
  const specParts = [];
  const outlines = [];
  const included = new Set();
  const tableText = [
    story.text,
    ...Object.values(specs).map((text) => requirementText(text, ids)),
  ].join("\n");
  for (const [file, text] of Object.entries(specs)) {
    const number = /(\d{2})-/.exec(path.basename(file))[1];
    const defined = text
      .split("\n")
      .map((line) => requirementStart.exec(line)?.[1])
      .filter((id) => ids.has(id));
    const named = new RegExp(`\\bspecs? (?:\\d{2}/)*${number}\\b`).test(story.text);
    for (const id of defined) missing.delete(id);
    const cited = defined.length > 0;
    if (!cited || !readInFull) {
      const extracted = extractSpec(text, ids, tableText, cited);
      for (const id of extracted.found) included.add(id);
      if (extracted.text !== "") specParts.push(`# From ${file}\n\n${extracted.text}`);
      else if (!named) continue;
    }
    const headings = parseSections(text).map(({ line, title }) => `${line}: ${title}`);
    outlines.push(
      `### ${file}${readInFull && cited ? " (READ IN FULL)" : ""}\n${headings.join("\n")}`,
    );
  }
  if (missing.size > 0) {
    throw new Error(`${story.id} cites requirements no spec defines: ${[...missing].join(", ")}`);
  }

  const related = new Set(specParts.join("\n").match(requirementId) ?? []);
  const locations = [];
  for (const [file, text] of Object.entries(specs)) {
    for (const [index, line] of text.split("\n").entries()) {
      const id = requirementStart.exec(line)?.[1];
      if (id && related.has(id) && !included.has(id)) locations.push(`${id} ${file}:${index + 1}`);
    }
  }

  const mentionsStory = new RegExp(`\\b${story.id}\\b`);
  const storyNotes = notes.filter((note) => mentionsStory.test(note.text));
  const dependents = stories.filter(({ depends }) => depends.includes(story.id)).map(({ id }) => id);
  const entries = progress.split("\n").filter((line) => line.trim() !== "");
  const recent = new Set(entries.slice(-recentProgressLines));
  const dependencyEntry = (line) =>
    story.depends.some((id) => new RegExp(`^\\S+ — ${id}\\b`).test(line));
  const trim = (line, limit) =>
    line.length <= limit ? line : `${line.slice(0, limit)}… (${line.length - limit} more characters)`;
  // A dependency's newest entries come first, so a story sees the outcome that
  // matters rather than the first attempt.
  const dependencyLines = entries
    .filter((line) => dependencyEntry(line))
    .slice(-dependencyEntryLimit)
    .map((line) => trim(line, progressEntryLimit));
  const history = [
    ...dependencyLines,
    ...entries.filter((line) => recent.has(line)).map((line) => trim(line, progressEntryLimit)),
  ];

  const text = [
    `# Story packet: ${story.id}`,
    `Selected from fix_plan.md:${story.line}. Status: ${story.done ? "done" : story.blocked ? "blocked" : "open"}. Next eligible after it: ${
      eligible.filter(({ id }) => id !== story.id).slice(0, 5).map(({ id }) => id).join(", ") || "none"
    }. Stories that depend on it: ${dependents.join(", ") || "none"}.`,
    readInFull
      ? "**High-risk story: read every spec marked READ IN FULL below before implementing.**"
      : "Spec text below is an extract. Open the outlined section whenever a rule is unclear or looks incomplete.",
    `## Story\n\n${story.text}`,
    ...(storyNotes.length > 0
      ? [`## Backlog notes naming this story\n\n${storyNotes.map((note) => note.text).join("\n")}`]
      : []),
    topLevelSection(backlog, "Build rules"),
    topLevelSection(backlog, "Builder gates"),
    `## Progress: dependencies and latest entries\n\n${history.join("\n")}`,
    ...(ids.size === 0
      ? ["**This story cites no requirement IDs. Find the governing requirements in specs/ before implementing.**"]
      : []),
    ...specParts,
    ...(locations.length > 0
      ? [`## Related requirements, not included\n\n${locations.join("\n")}`]
      : []),
    ...(outlines.length > 0 ? [`## Spec outlines (line: heading)\n\n${outlines.join("\n\n")}`] : []),
  ].join("\n\n");
  return { story, ids: [...ids], text: `${text}\n` };
};

export const loadInputs = async () => {
  const read = (file) => readFile(path.join(root, file), "utf8");
  const files = (await readdir(path.join(root, "specs"))).filter((file) => /^\d{2}-.*\.md$/.test(file));
  const specs = {};
  for (const file of files.sort()) specs[`specs/${file}`] = await read(`specs/${file}`);
  return { backlog: await read("fix_plan.md"), progress: await read("progress.txt"), specs };
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // `--next` prints the next eligible story's id, or exits non-zero when no
  // story can be worked on. The build runner uses it to avoid paying for a
  // model call that would only report that there is nothing to do.
  if (process.argv[2] === "--next") {
    const { stories } = parseBacklog((await loadInputs()).backlog);
    const eligible = eligibleStories(stories);
    if (eligible.length === 0) process.exit(1);
    console.log(eligible[0].id);
    process.exit(0);
  }
  try {
    const packet = buildPacket({ ...(await loadInputs()), storyId: process.argv[2] });
    await mkdir(path.join(root, path.dirname(outputPath)), { recursive: true });
    await writeFile(path.join(root, outputPath), packet.text);
    console.log(
      `${packet.story.id}: ${outputPath} (${Buffer.byteLength(packet.text)} bytes, ${packet.text.split("\n").length} lines)`,
    );
  } catch (error) {
    console.error(`story packet failed: ${error.message}`);
    process.exitCode = 1;
  }
}
