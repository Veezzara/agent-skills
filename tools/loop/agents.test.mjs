import assert from "node:assert/strict";
import test from "node:test";
import { selectExecutorSettings } from "./agents.mjs";

const defaults = { harness: "codex", model: "build" };

test("пример настроек и поля других разделов не меняют исполнителя", () => {
  const card = [
    "# T1", "~~~markdown", "## Исполнитель", "model: example", "~~~",
    "## Проверка", "harness: opencode",
  ].join("\n");
  assert.deepEqual(selectExecutorSettings(defaults, card), defaults);
});

test("неверная настройка не подменяется значением роли", () => {
  for (const field of ["harness: unknown", "model: ", "model: first\nmodel: second"]) {
    assert.throws(() => selectExecutorSettings(defaults, "## Исполнитель\n" + field));
  }
});
