export default {
  probe: ["opencode", "session", "list", "--format", "json"],
  unavailable: "OpenCode CLI не установлен или не читает список сессий",
  run({ session, title, model = "deepseek/deepseek-flash" }, prompt) {
    if (!session && !title) throw Error("Для новой сессии OpenCode нужен --title");
    const target = session ? ["--session", session] : ["--title", title];
    return ["opencode", "run", "--format", "json", "--model", model, ...target, "--", prompt];
  },

  /** @returns {import("./index.mjs").HarnessEvent} */
  parseEvent(event) {
    const result = { sessionId: event.sessionID };
    if (event.type === "error") {
      result.failure = event.error?.message || event.error?.data?.message ||
        event.message || "Сбой сессии";
    }
    if (event.type === "text") result.text = event.part?.text;
    if (event.type === "step_finish") result.complete = event.part?.reason === "stop";
    return result;
  },
};
