import test from "node:test";
import { recordMeteredRequest } from "../registry.mjs";

test("intentional aggregate counter violation", () => {
  recordMeteredRequest();
});
