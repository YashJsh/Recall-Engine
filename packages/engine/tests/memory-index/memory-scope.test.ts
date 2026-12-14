import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { assertMemoryScope, isUuid, normalizeMemoryText } from "../../src/memory-index/memory-scope.js";

describe("memory scope helpers", () => {
  it("isUuid accepts UUIDs and rejects anything else", () => {
    assert.equal(isUuid(randomUUID()), true);
    assert.equal(isUuid(randomUUID().toUpperCase()), true);
    assert.equal(isUuid("not-a-uuid"), false);
    assert.equal(isUuid(""), false);
    assert.equal(isUuid(`${randomUUID()}x`), false);
  });

  it("assertMemoryScope throws for a bad tenant or user id", () => {
    assert.doesNotThrow(() => assertMemoryScope({ tenantId: randomUUID(), userId: randomUUID() }));
    assert.throws(() => assertMemoryScope({ tenantId: "t", userId: randomUUID() }), /tenantId must be a UUID/);
    assert.throws(() => assertMemoryScope({ tenantId: randomUUID(), userId: "u" }), /userId must be a UUID/);
  });

  it("normalizeMemoryText ignores case, surrounding space and repeated whitespace", () => {
    assert.equal(normalizeMemoryText("  The User\tran  a\nMarathon. "), "the user ran a marathon.");
    assert.equal(
      normalizeMemoryText("The user ran a marathon."),
      normalizeMemoryText("the user  RAN a marathon."),
    );
  });
});
