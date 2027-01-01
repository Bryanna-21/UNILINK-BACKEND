const test = require("node:test");
const assert = require("node:assert");
const { createDocumentBackfill } = require("../src/services/documentBackfill");

test("documents posted before processing status existed are selected", () => {
  const job = createDocumentBackfill({ Post: {}, render() {}, uploadPage() {}, isSupported: () => true });
  const legacy = job.candidateQuery().$or.find((c) => c.media.$elemMatch.processingStatus === null);
  assert.ok(legacy);
  assert.equal(job.needsRender({ type: "document" }, { createdAt: new Date(0) }), true);
});
