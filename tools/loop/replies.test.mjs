import assert from "node:assert/strict";
import test from "node:test";
import { buildRepairPrompt, parseReply, ReplyError } from "./replies.mjs";

const validExecutor = { status: "ready-for-review", result: "Проверено" };
const validReviewer = {
  status: "approved", result: "Принято", inScope: [], outOfScope: [],
};

test("исполнитель принимает JSON и одиночный Markdown-блок", () => {
  assert.deepEqual(parseReply("executor", JSON.stringify(validExecutor)), validExecutor);
  for (const text of [
    "```json\n" + JSON.stringify(validExecutor) + "\n```",
    "```\n" + JSON.stringify(validExecutor) + "\n```",
    "\n  ```json  \r\n" + JSON.stringify(validExecutor) + "\r\n```  \n",
  ]) {
    assert.deepEqual(parseReply("executor", text), validExecutor);
  }
});

test("ревьюер принимает JSON и одиночный Markdown-блок", () => {
  assert.deepEqual(parseReply("reviewer", JSON.stringify(validReviewer)), validReviewer);
  assert.deepEqual(
    parseReply("reviewer", "```json\n" + JSON.stringify(validReviewer) + "\n```"),
    validReviewer,
  );
});

for (const role of ["executor", "reviewer"]) {
  const valid = role === "reviewer" ? validReviewer : validExecutor;
  for (const [name, text] of [
    ["текст перед JSON", "Вот ответ: " + JSON.stringify(valid)],
    ["произвольная проза", "Я всё сделал, но сейчас не могу вернуть JSON."],
    ["текст после блока", "```json\n" + JSON.stringify(valid) + "\n```\nГотово"],
    ["несколько блоков", "```json\n" + JSON.stringify(valid) + "\n```\n```json\n{}\n```"],
  ]) {
    test(role + " отклоняет " + name, () => {
      assert.throws(() => parseReply(role, text), ReplyError);
    });
  }
}

test("исполнитель отклоняет неверные поля", () => {
  for (const reply of [
    {},
    { status: "approved", result: "ok" },
    { status: "ready-for-review" },
    { status: "ready-for-review", result: "  " },
    { status: "blocked" },
    { status: "blocked", reason: 42 },
    [],
    null,
  ]) {
    assert.throws(() => parseReply("executor", JSON.stringify(reply)), ReplyError);
  }
});

test("ревьюер отклоняет неверные поля", () => {
  for (const reply of [
    {},
    { status: "ready-for-review", result: "ok" },
    { status: "approved" },
    { status: "approved", result: "ok", inScope: "нет" },
    { status: "approved", result: "ok", outOfScope: [""] },
    { status: "needs-fixes", result: "ok" },
    { status: "needs-fixes", result: "ok", blockingFindings: [] },
    { status: "needs-fixes", result: "ok", blockingFindings: [" "] },
    { status: "blocked", reason: "" },
  ]) {
    assert.throws(() => parseReply("reviewer", JSON.stringify(reply)), ReplyError);
  }
});

test("валидный blocked не является ошибкой", () => {
  const blocked = { status: "blocked", reason: "Нужна спецификация" };
  assert.deepEqual(parseReply("executor", JSON.stringify(blocked)), blocked);
  assert.deepEqual(parseReply("reviewer", JSON.stringify(blocked)), blocked);
});

for (const role of ["executor", "reviewer"]) {
  test("запрос на исправление " + role + " содержит ошибку и формат роли", () => {
    const prompt = buildRepairPrompt(role, "Некорректный JSON: позиция 1");
    assert.ok(prompt.includes("Некорректный JSON: позиция 1"));
    assert.match(prompt, /Верни прежний результат одним JSON-объектом без пояснений и Markdown/);
    assert.match(prompt, /"status":"blocked"/);
    assert.doesNotMatch(prompt, /\/(?:next-ticket|code-review)/);
    assert.ok(prompt.includes(role === "reviewer" ? '"approved"' : '"ready-for-review"'));
  });
}
