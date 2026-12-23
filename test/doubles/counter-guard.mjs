import { afterEach, beforeEach } from "node:test";
import {
  assertCounterCounts,
  clearExpectedCounterCounts,
  getExpectedCounters,
  resetCounters,
} from "./registry.mjs";

beforeEach(() => {
  resetCounters();
  clearExpectedCounterCounts();
});

afterEach(() => {
  try {
    assertCounterCounts(getExpectedCounters());
  } finally {
    resetCounters();
    clearExpectedCounterCounts();
  }
});
