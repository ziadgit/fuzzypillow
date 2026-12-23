import assert from "node:assert/strict";
import test from "node:test";
import {
  StarterRunnerError,
  runStarterSeed,
} from "../scripts/starter-runner.mjs";

const expectCode = async (operation, code) => {
  await assert.rejects(operation, (error) => {
    assert.equal(error instanceof StarterRunnerError, true);
    assert.equal(error.code, code);
    return true;
  });
};

test("invokes the starter seed once with only the selected article", async () => {
  const calls = [];
  const result = await runStarterSeed({
    articleId: "candidate-articles|fixture",
    driver: {
      async seed(args) {
        calls.push(args);
        return { state: "created", postId: "posts|starter" };
      },
    },
  });
  assert.deepEqual(calls, [{ articleId: "candidate-articles|fixture" }]);
  assert.equal(Object.hasOwn(calls[0], "requestKey"), false);
  assert.deepEqual(result, {
    articleId: "candidate-articles|fixture",
    state: "created",
    postId: "posts|starter",
  });
});

test("returns the server's existing result for a repeated article seed", async () => {
  const result = await runStarterSeed({
    articleId: "candidate-articles|fixture",
    driver: {
      async seed() {
        return { state: "existing", postId: "posts|starter" };
      },
    },
  });
  assert.equal(result.state, "existing");
  assert.equal(result.postId, "posts|starter");
});

test("rejects invalid operators and malformed server results", async () => {
  await expectCode(
    runStarterSeed({ articleId: "", driver: { seed() {} } }),
    "invalid_article_id",
  );
  await expectCode(
    runStarterSeed({ articleId: "candidate-articles|fixture", driver: {} }),
    "invalid_driver",
  );
  await expectCode(
    runStarterSeed({
      articleId: "candidate-articles|fixture",
      driver: { async seed() { return { state: "created" }; } },
    }),
    "invalid_seed_result",
  );
  await expectCode(
    runStarterSeed({
      articleId: "candidate-articles|fixture",
      driver: { async seed() { return { state: "failed", postId: "posts|starter" }; } },
    }),
    "invalid_seed_result",
  );
});
