#!/usr/bin/env node
import path from "node:path";
import { pathToFileURL } from "node:url";

export class StarterRunnerError extends Error {
  constructor(code) {
    super(code);
    this.name = "StarterRunnerError";
    this.code = code;
  }
}

export const runStarterSeed = async ({ articleId, driver }) => {
  if (typeof articleId !== "string" || articleId.length === 0 || articleId.length > 128) {
    throw new StarterRunnerError("invalid_article_id");
  }
  if (!driver || typeof driver.seed !== "function") {
    throw new StarterRunnerError("invalid_driver");
  }

  const result = await driver.seed({ articleId });
  if (
    !result ||
    !["created", "existing"].includes(result.state) ||
    typeof result.postId !== "string" ||
    result.postId.length === 0
  ) {
    throw new StarterRunnerError("invalid_seed_result");
  }
  return {
    articleId,
    state: result.state,
    postId: result.postId,
  };
};

const usage = () => {
  console.error("Usage: seed:local <article-id> --driver <module>");
};

const fail = (code) => {
  console.error(JSON.stringify({ error: code }));
  process.exitCode = 1;
};

const main = async () => {
  const args = process.argv.slice(2);
  const articleId = args[0];
  const driverFlag = args.indexOf("--driver");
  const driverPath = driverFlag === -1 ? undefined : args[driverFlag + 1];
  if (
    articleId === undefined ||
    driverPath === undefined ||
    args.length !== 3 ||
    driverFlag !== 1
  ) {
    usage();
    process.exit(2);
  }

  try {
    const module = await import(pathToFileURL(path.resolve(driverPath)).href);
    const factory = module.createDriver ?? module.default;
    const driver =
      typeof factory === "function"
        ? await factory({ articleId })
        : factory;
    const result = await runStarterSeed({ articleId, driver });
    console.log(JSON.stringify(result));
  } catch (error) {
    if (error instanceof StarterRunnerError) {
      fail(error.code);
    } else {
      fail("seed_failed");
    }
  }
};

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  await main();
}
