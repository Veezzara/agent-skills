#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf '%s\n' 'Использование: ./install.sh [--dry-run] [--target КАТАЛОГ]'
}

dry_run=false
target_dir="$HOME/.agents/skills"
while (( $# )); do
  case "$1" in
    --dry-run) dry_run=true; shift ;;
    --target)
      if [[ -z ${2:-} || $2 == --* ]]; then
        usage >&2
        exit 2
      fi
      target_dir=$2
      shift 2
      ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done

repo_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
if [[ ( -e "$target_dir" || -L "$target_dir" ) && ! -d "$target_dir" ]]; then
  printf 'Конфликт: %s не является каталогом\n' "$target_dir" >&2
  exit 1
fi

shopt -s nullglob
skills=("$repo_dir"/.agents/skills/*/SKILL.md)
if (( ${#skills[@]} == 0 )); then
  printf 'Скиллы не найдены в %s\n' "$repo_dir" >&2
  exit 1
fi

pending=()
conflict=false
for skill in "${skills[@]}"; do
  source_dir=${skill%/SKILL.md}
  link="$target_dir/${source_dir##*/}"
  if [[ -L "$link" && "$link" -ef "$source_dir" ]]; then
    printf 'Уже установлен: %s\n' "$link"
  elif [[ -e "$link" || -L "$link" ]]; then
    printf 'Конфликт: %s уже существует\n' "$link" >&2
    conflict=true
  else
    pending+=("$source_dir")
  fi
done
if "$conflict"; then exit 1; fi
if (( ${#pending[@]} == 0 )); then exit 0; fi

if ! "$dry_run"; then mkdir -p -- "$target_dir"; fi
for source_dir in "${pending[@]}"; do
  link="$target_dir/${source_dir##*/}"
  if "$dry_run"; then
    printf 'Будет создана ссылка: %s -> %s\n' "$link" "$source_dir"
  else
    ln -sT -- "$source_dir" "$link"
    printf 'Установлен: %s -> %s\n' "$link" "$source_dir"
  fi
done
