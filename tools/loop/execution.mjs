import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { readFileSync, existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { isRunReserved, readPublishedRun, readRun, RunStartError } from "../harness/runs.mjs";
import { fileURLToPath } from "node:url";

const harnessCli = fileURLToPath(new URL("../harness/cli.mjs", import.meta.url));

function buildSpecSection(planDirectory, card) {
  const path = resolve(planDirectory, "../spec.md");
  if (!existsSync(path) && !card.includes("../spec.md")) return "";

  const spec = readFileSync(path, "utf8");
  return spec ? "Спека\n" + spec : "";
}

function buildSkillInvocation(name) {
  const path = realpathSync(new URL(`../../.agents/skills/${name}/SKILL.md`, import.meta.url));
  return `Выполни /${name} --autonomous по инструкции из ${path}`;
}

/**
 * @param {import("./plan.mjs").Ticket} ticket
 * @param {import("./plan.mjs").Ticket} [original] Контекст для блокирующего исправления.
 */
export function buildExecutorPrompt(planDirectory, { state, title, card }, original) {
  const context = original ? "\n\nИсходная карточка для контекста:\n" + original.card : "";
  const instruction = state.status === "conflict"
    ? "Разреши конфликты слияния в текущем каталоге. Отметь решения через git add или git rm. " +
      "Проверь результат. Оставь слияние открытым, Loop сам создаст коммит."
    : "";
  return `${buildSkillInvocation("next-ticket")}
Назначенный тикет ${state.id} «${title}»
${instruction}

Итоговый ответ только в JSON
{"status":"ready-for-review","result":"Что сделано и как проверено"}
{"status":"blocked","reason":"Причина и условие продолжения"}

История попыток: ${JSON.stringify(state.runs?.slice(0, -1) ?? [])}
Карточка:
${card}${context}

${buildSpecSection(planDirectory, card + context)}`;
}

export function buildReviewerPrompt(planDirectory, { state, card }, { base, candidate }) {
  return `${buildSkillInvocation("code-review")}
На ревью тикет ${state.id}
git diff ${base} ${candidate}

Для approved и needs-fixes раздели неблокирующие находки по границам спеки.
В inScope перечисли замечания в рамках спеки с ID требования и способом проверки,
в outOfScope — за пределами спеки. Каждая находка — отдельная строка массива.
Если находок нет, верни пустые массивы.

Итоговый ответ только в JSON
{"status":"approved","result":"Обоснование приёмки и проверки","inScope":[],"outOfScope":[]}
{"status":"needs-fixes","result":"Итог ревью","blockingFindings":["Дефект, место, последствия и способ проверки"],"inScope":[],"outOfScope":[]}
{"status":"blocked","reason":"Причина и условие продолжения"}

Для needs-fixes перечисли каждую блокирующую находку отдельной непустой строкой
массива blockingFindings.

Карточка:
${card}

${buildSpecSection(planDirectory, card)}`;
}

export function hasFinishedRun(runId) {
  const { state } = readRun(runId);
  return state === "success" || state === "error";
}

/**
 * Ошибку подготовки координатор должен обработать до выбора следующего тикета.
 * @returns {Promise<boolean>|false} false, если запуск уже занят другим launcher.
 */
export function startAgent(cwd, id, run, getPrompt, recovering) {
  const { runId } = run;
  if (recovering && isRunReserved(runId)) return false;
  if (!cwd) throw Error("Нет рабочего каталога для запуска " + runId);
  if (run.repairOf && !run.sessionId) throw Error("Нет идентификатора сессии для исправления ответа");
  return launchAgent(cwd, id, run, getPrompt(), recovering);
}

async function launchAgent(cwd, id, run, prompt, recovering) {
  const { runId, harness } = run;
  try {
    await promisify(execFile)(process.execPath, [
      harnessCli, "run", harness, "--detached", "--run-id", runId,
      ...(run.sessionId ? ["--session", run.sessionId] : []),
      ...(recovering ? ["--recover"] : []),
      ...(run.model ? ["--model", run.model] : []),
      "--title", "Loop " + id, "--", prompt,
    ], { cwd });
    return true;
  } catch (error) {
    // За время запуска CLI прежний launcher мог выиграть гонку за runId.
    if (error.stderr?.trim() === "runId уже занят: " + runId && isRunReserved(runId)) {
      return false;
    }
    if (error.code !== RunStartError.exitCode && error.syscall !== "spawn " + process.execPath) {
      throw error;
    }
    run.outcome = "error";
    throw Error(harness + ": " + (error.stderr?.trim() || error.message));
  }
}

/**
 * @param {import("./plan.mjs").AgentRun} run Заполняем sessionId и отмечаем подтверждённый сбой.
 * @param {() => Promise<boolean>|false} [resume] Только для назначения из предыдущего запуска Loop.
 * @returns {Promise<string>} Полный ответ успешно завершённого harness для проверки роли.
 */
export async function observeAgent(run, resume) {
  let response;
  while (true) {
    response = readPublishedRun(run.runId, true);
    if (response && response.state !== "running") break;
    // Launcher мог завершиться и после начала наблюдения. До публикации PID
    // блокировка отличает прерванный запуск от медленного старта worker.
    if (!response) {
      if (resume) {
        if (await resume()) resume = undefined;
      } else if (!isRunReserved(run.runId)) {
        throw Error("Нет подтверждения запуска " + run.harness);
      }
    }
    await delay(200);
  }
  if (response.sessionId) run.sessionId = response.sessionId;
  if (response.state === "error") {
    run.outcome = "error";
    throw Error(run.harness + ": " + response.reason);
  }
  if (response.state !== "success") {
    throw Error("Нет подтверждения завершения " + run.harness);
  }
  return response.text;
}
