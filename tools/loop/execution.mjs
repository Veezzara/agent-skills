import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { readRun } from "../harness/runs.mjs";
import { fileURLToPath } from "node:url";

const harnessCli = fileURLToPath(new URL("../harness/cli.mjs", import.meta.url));

function buildSpecSection(planDirectory, card) {
  const path = resolve(planDirectory, "../spec.md");
  if (!existsSync(path) && !card.includes("../spec.md")) return "";

  const spec = readFileSync(path, "utf8");
  if (!spec) return "";
  const instruction = "Спека целиком. Определи применимые требования по карточке, " +
    "учти общие ограничения и выполняй только назначенный тикет.";
  return instruction + "\n" + spec;
}

/** @param {import("./plan.mjs").Ticket} ticket */
export function buildExecutorPrompt(planDirectory, { state, title, card }) {
  return `Выполни только назначенный тикет ${state.id} «${title}» в текущем проекте.
Составь план, выполни реализацию и проверки. Согласуй план и реализацию самостоятельно, без обращения к человеку.
Не меняй план, карточки и другие задачи. Не запускай ревью, следующий тикет, коммит или публикацию.
Если продолжение требует выйти за границы, остановись и укажи причину и условие продолжения.
Итоговое сообщение — только JSON одного из двух видов:
{"status":"ready-for-review","result":"Что сделано и как проверено"}
{"status":"blocked","reason":"Причина и условие продолжения"}

История попыток: ${JSON.stringify(state.runs ?? [])}
Карточка:
${card}

${buildSpecSection(planDirectory, card)}`;
}

/**
 * @typedef {{status: "ready-for-review", result: string} |
 *           {status: "blocked", reason: string}} ExecutorReply
 */

/** @returns {ExecutorReply} */
function parseExecutorReply(text) {
  const reply = JSON.parse(text);
  if (reply?.status === "ready-for-review" &&
      typeof reply.result === "string" && reply.result.trim()) {
    return { status: "ready-for-review", result: reply.result };
  }
  if (reply?.status === "blocked" && typeof reply.reason === "string" && reply.reason.trim()) {
    return { status: "blocked", reason: reply.reason };
  }
  throw Error("Нет корректного результата исполнителя");
}

/**
 * @param {import("./plan.mjs").TicketState} state
 * @param {string} prompt
 * @param {import("./plan.mjs").ExecutorRun} run Заполняем sessionId и отмечаем подтверждённый сбой.
 * @returns {Promise<ExecutorReply>}
 */
export async function runExecutor(state, prompt, run) {
  const { runId, harness } = run;
  await promisify(execFile)(process.execPath, [
    harnessCli, "run", harness, "--detached", "--run-id", runId,
    "--title", "Loop " + state.id, "--", prompt,
  ], { cwd: state.workspace.path });

  return observeExecutor(run);
}

async function observeExecutor(run) {
  // Тот же интерфейс status и result, что в CLI harness, без процесса на каждый опрос.
  while (readRun(run.runId).state === "running") {
    await delay(200);
  }
  const response = readRun(run.runId, true);
  if (response.sessionId) run.sessionId = response.sessionId;
  if (response.state === "error") {
    run.outcome = "error";
    throw Error(run.harness + ": " + response.reason);
  }
  if (response.state !== "success") {
    throw Error("Нет подтверждения завершения " + run.harness);
  }
  return parseExecutorReply(response.text);
}
