#!/usr/bin/env bash
# Управление Forge: меню или команда (start, stop, restart, open, login, voice, telegram).
set -euo pipefail
self="$(readlink -f "$0")"
app="$(cd "$(dirname "$self")/.." && pwd)"
node="$app/node/bin/node"
if [ ! -x "$node" ]; then
  node="$(command -v node || true)"
fi
if [ -z "$node" ]; then
  echo "Node.js не найден. Переустановите Forge." >&2
  exit 1
fi
cmd="${1:-menu}"
if [ "$#" -gt 0 ]; then shift; fi
case "$(basename "$0")" in
  forge-stop) cmd=stop ;;
  forge-login) cmd=login ;;
  forge-voice) cmd=voice ;;
  forge-telegram) cmd=telegram ;;
  forge-telegram-start) cmd=telegram-start ;;
  forge-telegram-stop) cmd=telegram-stop ;;
esac
run() {
  (cd "$app" && "$node" "$@")
}
menu() {
  while true; do
    echo
    echo "FORGE · http://127.0.0.1:${FORGE_PORT:-4387}"
    echo "1. Запустить"
    echo "2. Открыть в браузере"
    echo "3. Остановить"
    echo "4. Перезапустить"
    echo "5. Войти в аккаунты"
    echo "6. Голосовая модель"
    echo "7. Настроить Telegram"
    echo "0. Выход"
    read -r -p "Выберите пункт: " choice || exit 0
    case "$choice" in
      1) run launch.mjs ;;
      2) run launch.mjs ;;
      3) run launch.mjs --stop ;;
      4) run launch.mjs --restart ;;
      5) run login.mjs ;;
      6) run speech-model.mjs ;;
      7) run telegram.mjs --setup ;;
      0) exit 0 ;;
      *) echo "Неизвестный пункт" ;;
    esac
  done
}
case "$cmd" in
  menu) menu ;;
  start | open) run launch.mjs ;;
  stop) run launch.mjs --stop ;;
  restart) run launch.mjs --restart ;;
  login) run login.mjs ;;
  voice) run speech-model.mjs ;;
  telegram) run telegram.mjs --setup ;;
  telegram-start) run telegram.mjs --start ;;
  telegram-stop) run telegram.mjs --stop ;;
  *)
    echo "Команды: forge [start|open|stop|restart|login|voice|telegram|telegram-start|telegram-stop]" >&2
    exit 1
    ;;
esac
