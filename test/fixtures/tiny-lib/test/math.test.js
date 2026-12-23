import assert from "node:assert";
import { add, double, hasTag } from "../lib/index.js";

describe("tiny-lib", () => {
  it("adds numbers", () => {
    assert.strictEqual(add(1, 2), 3);
  });

  it("doubles a list", () => {
    assert.deepStrictEqual(double([1, 2]), [2, 4]);
  });

  it("finds a tag that is not first", () => {
    assert.strictEqual(hasTag(["a", "b"], "b"), true);
  });
});
