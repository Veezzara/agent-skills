import argparse
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID


def codex_metadata(session_id):
    home = Path(os.getenv("CODEX_HOME") or Path.home() / ".codex")
    log = None
    model = None
    try:
        suffix = str(UUID(session_id))
        log = next((home / "sessions").glob(f"*/*/*/rollout-*-{suffix}.jsonl"), None)
        if log:
            with log.open("rb") as stream:
                for line in stream:
                    if b'"turn_context"' not in line:
                        continue
                    try:
                        event = json.loads(line)
                    except ValueError:
                        continue
                    if event.get("type") == "turn_context":
                        model = event["payload"].get("model")
    except (ValueError, OSError):
        pass
    return str(log.absolute()) if log else None, model


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("harness")
    parser.add_argument("--session-id")
    parser.add_argument("--session-log")
    parser.add_argument("--model")
    args = parser.parse_args()
    message = sys.stdin.read().removesuffix("\n")
    if not message.strip():
        parser.error("Нет текста замечания")

    if args.harness == "codex":
        args.session_id = args.session_id or os.getenv("CODEX_THREAD_ID") or os.getenv("CODEX_SESSION_ID")
        if args.session_id:
            log, model = codex_metadata(args.session_id)
            args.session_log = args.session_log or log
            args.model = args.model or model

    cwd = Path.cwd()
    project = next((p for p in (cwd, *cwd.parents) if (p / ".git").exists()), cwd)
    entry = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "project": str(project),
        **vars(args),
        "message": message,
    }
    journal = Path.home() / ".agents" / "friction.jsonl"
    journal.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(journal, os.O_APPEND | os.O_CREAT | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "a", encoding="utf-8") as stream:
        stream.write(json.dumps(entry, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
