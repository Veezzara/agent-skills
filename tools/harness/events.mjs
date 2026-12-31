import { createInterface } from "node:readline";
import { getHarness } from "./adapters/index.mjs";

/**
 * @param {NodeJS.ReadableStream} stdout Живой поток или сохранённый JSONL.
 * @param {{harness: string, sessionId?: string}} run Заполняем ID из событий.
 * @returns {Promise<{complete: boolean, text?: string, failure?: string,
 *   conflict?: boolean}>} conflict означает расхождение ID сессии.
 */
export async function readHarnessEvents(stdout, run) {
  const response = { complete: false, text: undefined, failure: undefined };
  const harness = getHarness(run.harness);

  for await (const line of createInterface({ input: stdout })) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!event) continue;

    const { sessionId, failure, text, complete } = harness.parseEvent(event);
    if (failure) response.failure = failure;
    if (text !== undefined) response.text = text;
    if (complete !== undefined) {
      response.complete = complete && Boolean(response.text);
      if (!complete) response.text = undefined;
    }
    if (sessionId) {
      if (run.sessionId && run.sessionId !== sessionId) response.conflict = true;
      run.sessionId = sessionId;
    }
  }
  return response;
}
