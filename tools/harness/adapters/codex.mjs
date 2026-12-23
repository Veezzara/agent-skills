export default {
  probe: ["codex", "exec", "--version"],
  unavailable: "Codex CLI с командой exec недоступен",
  run({ session, model }, prompt) {
    if (session && !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(session))
      throw Error("Для продолжения Codex нужен UUID сессии");
    const args = ["codex", "--sandbox", "workspace-write", "--ask-for-approval", "never", "exec"];
    if (session) args.push("resume");
    args.push("--json");
    if (model) args.push("--model", model);
    if (session) args.push(session);
    return [...args, "--", prompt];
  },
};
