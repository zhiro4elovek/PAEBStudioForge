#!/usr/bin/env bash
# Установщик Forge для Linux x64. Запуск: bash install.sh
# Параметры: --yes (без вопросов), --no-start (не запускать Forge и вход в аккаунты).
set -euo pipefail

NODE_VERSION="24.24.0"
NODE_SHA256="e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17"
NODE_URL="https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz"
FFMPEG_URL="https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz"
FFMPEG_SHA256="abda8d77ce8309141f83ab8edf0596834087c52467f6badf376a6a2a4c87cf67"

BASE="${FORGE_BASE:-$HOME/.local/opt/forge}"
APP="$BASE/app"
PORT="${FORGE_PORT:-4387}"
YES=0
START=1
for arg in "$@"; do
  case "$arg" in
    --yes | -y) YES=1 ;;
    --no-start) START=0 ;;
    *) echo "Неизвестный параметр: $arg" >&2; exit 1 ;;
  esac
done
if [ "${FORGE_YES:-0}" = "1" ]; then YES=1; fi

say() { printf '%s\n' "$*"; }
fail() {
  printf 'Ошибка: %s\n' "$*" >&2
  exit 1
}
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    return 1
  fi
}
download() {
  local url="$1" out="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 -o "$out" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$out" "$url"
  else
    fail "Нужна программа curl или wget"
  fi
}
check_download() {
  local file="$1" want="$2" name="$3" got
  got="$(sha256_of "$file")" || fail "Нужна программа sha256sum"
  if [ "$got" != "$want" ]; then
    fail "Контрольная сумма $name не совпала"
  fi
}

[ "$(uname -s)" = "Linux" ] || fail "Этот установщик только для Linux"
[ "$(uname -m)" = "x86_64" ] || fail "Нужен Linux x64 (x86_64)"

here="$(cd "$(dirname "$0")" && pwd)"
payload="$here/payload"
if [ ! -d "$payload" ]; then
  if [ -f "$here/server.mjs" ]; then
    payload="$here"
  else
    fail "Папка payload не найдена рядом с install.sh"
  fi
fi

command -v tar >/dev/null 2>&1 || fail "Нужна программа tar"
command -v git >/dev/null 2>&1 || fail "Git не найден. Установите его: sudo apt install git (или sudo dnf install git)"

if [ "$YES" != "1" ]; then
  say "Forge для Linux x64. Для установки нужен интернет. Закройте Forge перед обновлением."
  say "Агенты имеют полный доступ к файлам и командам пользователя. Открывайте только доверенные проекты."
  read -r -p "Enter — установить, Q — отмена: " answer || answer="q"
  case "$answer" in
    q | Q | й | Й) exit 0 ;;
  esac
fi

if (exec 3<>"/dev/tcp/127.0.0.1/$PORT") >/dev/null 2>&1; then
  fail "Порт $PORT занят. Остановите Forge и повторите установку."
fi

mkdir -p "$BASE"
stage="$BASE/stage-$$-$RANDOM"
work="$BASE/download-$$-$RANDOM"
mkdir -p "$stage/tools" "$stage/bin" "$work"
cleanup() { rm -rf "$work" 2>/dev/null || true; }
trap cleanup EXIT

say "Копирование файлов Forge..."
cp -a "$payload/." "$stage/"

say "Загрузка Node.js $NODE_VERSION ..."
download "$NODE_URL" "$work/node.tar.xz"
check_download "$work/node.tar.xz" "$NODE_SHA256" "Node.js"
tar -xJf "$work/node.tar.xz" -C "$stage"
mv "$stage/node-v${NODE_VERSION}-linux-x64" "$stage/node"

say "Загрузка FFmpeg ..."
download "$FFMPEG_URL" "$work/ffmpeg.tar.xz"
check_download "$work/ffmpeg.tar.xz" "$FFMPEG_SHA256" "FFmpeg"
mkdir -p "$work/ffmpeg"
tar -xJf "$work/ffmpeg.tar.xz" -C "$work/ffmpeg" --strip-components=1
cp "$work/ffmpeg/ffmpeg" "$stage/tools/ffmpeg"
cp "$work/ffmpeg/ffprobe" "$stage/tools/ffprobe"
chmod +x "$stage/tools/ffmpeg" "$stage/tools/ffprobe"
rm -rf "$work/ffmpeg" "$work/node.tar.xz" "$work/ffmpeg.tar.xz"

node="$stage/node/bin/node"
npm="$stage/node/lib/node_modules/npm/bin/npm-cli.js"
export PATH="$stage/node/bin:$stage/tools:$PATH"

say "Установка зависимостей Forge ..."
(cd "$stage" && "$node" "$npm" ci --ignore-scripts --include=optional --no-fund --no-audit)
say "Установка CLI агентов ..."
(cd "$stage/tools" && "$node" "$npm" ci --ignore-scripts --include=optional --no-fund --no-audit)
claude_bin="$stage/tools/node_modules/@anthropic-ai/claude-code-linux-x64/claude"
if [ -f "$claude_bin" ]; then chmod +x "$claude_bin"; fi

chmod +x "$stage/bin/forge"
if [ -f "$stage/update.sh" ]; then chmod +x "$stage/update.sh"; fi

say "Проверка компонентов ..."
if ! (cd "$stage" && "$node" check.mjs); then
  rm -rf "$stage"
  fail "Проверка компонентов не пройдена"
fi

say "Загрузка голосовой модели ..."
if ! command -v bzip2 >/dev/null 2>&1; then
  say "Внимание: нужна программа bzip2. Установите её: sudo apt install bzip2"
  say "Голосовой ввод пока недоступен. Повторите загрузку командой forge voice."
elif ! (cd "$stage" && "$node" speech-model.mjs); then
  say "Внимание: голосовой ввод недоступен. Повторите загрузку командой forge voice."
fi

backup=""
if [ -e "$APP" ]; then
  if [ ! -f "$APP/check.mjs" ] && [ -n "$(ls -A "$APP" 2>/dev/null || true)" ]; then
    rm -rf "$stage"
    fail "Каталог уже используется: $APP"
  fi
  backup="$BASE/old-$$-$RANDOM"
  mv "$APP" "$backup"
fi
if ! mv "$stage" "$APP"; then
  if [ -n "$backup" ] && [ -d "$backup" ]; then mv "$backup" "$APP"; fi
  fail "Не удалось установить файлы в $APP"
fi
if [ -n "$backup" ]; then rm -rf "$backup" 2>/dev/null || true; fi

bin="$HOME/.local/bin"
mkdir -p "$bin"
ln -sf "$APP/bin/forge" "$bin/forge"
for name in forge-stop forge-login forge-voice forge-telegram forge-telegram-start forge-telegram-stop; do
  ln -sf "$APP/bin/forge" "$bin/$name"
done

desktop_quote() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//\`/\\\`}"
  s="${s//\$/\\\$}"
  s="${s//%/%%}"
  printf '"%s"' "$s"
}
apps="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
mkdir -p "$apps"
desktop="$apps/forge.desktop"
printf '[Desktop Entry]\nType=Application\nName=Forge\nComment=Forge: Codex, Claude Code и Pi\nExec=%s open\nPath=%s\nTerminal=false\nCategories=Development;\n' "$(desktop_quote "$APP/bin/forge")" "$APP" >"$desktop"
chmod +x "$desktop"
if command -v xdg-user-dir >/dev/null 2>&1; then
  desktop_dir="$(xdg-user-dir DESKTOP 2>/dev/null || true)"
else
  desktop_dir="$HOME/Desktop"
fi
if [ -n "${desktop_dir:-}" ] && [ -d "$desktop_dir" ] && [ "$desktop_dir" != "$HOME" ]; then
  cp "$desktop" "$desktop_dir/Forge.desktop" 2>/dev/null || true
  chmod +x "$desktop_dir/Forge.desktop" 2>/dev/null || true
fi

say ""
say "Forge установлен: $APP"
say "Данные: ${FORGE_DATA:-${XDG_DATA_HOME:-$HOME/.local/share}/Forge}"
say "Запуск: forge (меню) или forge start"
if ! printf '%s' ":$PATH:" | grep -q ":$bin:"; then
  say "Добавьте $bin в PATH, если команда forge не найдена."
fi
say ""
if [ "$START" = "1" ]; then
  (cd "$APP" && "$APP/node/bin/node" login.mjs) || true
  (cd "$APP" && "$APP/node/bin/node" launch.mjs) || true
fi
