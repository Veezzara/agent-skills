import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import harnesses from "./adapters/index.mjs";
import { readHarnessEvents } from "./events.mjs";

function readEvents(run, ...events) {
  const lines = events.map(event => JSON.stringify(event) + "\n");
  return readHarnessEvents(Readable.from(lines), run);
}

test("читатель использует формат зарегистрированного адаптера и сверяет сессию", async t => {
  t.after(() => { delete harnesses.custom; });
  harnesses.custom = {
    parseEvent(event) {
      return { sessionId: event.id, text: event.answer, complete: event.done };
    },
  };
  const run = { harness: "custom", sessionId: "old" };
  const reply = await readEvents(run, { id: "new", answer: "OK", done: true });
  assert.equal(reply.text, "OK");
  assert.equal(reply.complete, true);
  assert.equal(run.sessionId, "new");
  assert.equal(reply.conflict, true);
});
