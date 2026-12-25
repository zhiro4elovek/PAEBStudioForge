#!/usr/bin/env bash
# Обновление Forge на Linux. Запускается сервером отдельно от его процесса.
# Аргументы: appDir stageDir oldDir tempDir logFile port version
set -uo pipefail
app="$1"
stage="$2"
old="$3"
tmp="$4"
logfile="$5"
port="$6"
version="$7"
parent="$(dirname "$app")"
keep=("node" "tools" "node_modules")

log() {
  mkdir -p "$(dirname "$logfile")" 2>/dev/null || true
  printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >>"$logfile" 2>/dev/null || true
}
node_of() {
  if [ -x "$1/node/bin/node" ]; then
    echo "$1/node/bin/node"
  elif command -v node >/dev/null 2>&1; then
    command -v node
  fi
}
port_open() {
  (exec 3<>"/dev/tcp/127.0.0.1/$port") >/dev/null 2>&1
}
wait_port() {
  local want="$1" secs="$2" i
  for ((i = 0; i < secs * 2; i++)); do
    if port_open; then
      [ "$want" = "1" ] && return 0
    else
      [ "$want" = "0" ] && return 0
    fi
    sleep 0.5
  done
  return 1
}
http_ready() {
  local node
  node="$(node_of "$app")"
  [ -n "$node" ] || return 1
  "$node" -e "fetch('http://127.0.0.1:'+process.argv[1],{signal:AbortSignal.timeout(2000)}).then(r=>r.text()).then(t=>process.exit(t.includes('<title>Forge</title>')?0:1)).catch(()=>process.exit(1))" "$port" >/dev/null 2>&1
}
wait_http() {
  local secs="$1" i
  for ((i = 0; i < secs; i++)); do
    http_ready && return 0
    sleep 1
  done
  return 1
}
kill_app_processes() {
  local p pid cwd cmd
  for p in /proc/[0-9]*; do
    pid="${p#/proc/}"
    [ "$pid" = "$$" ] && continue
    cwd="$(readlink "$p/cwd" 2>/dev/null)" || continue
    [ "$cwd" = "$app" ] || continue
    cmd="$(tr '\0' ' ' <"$p/cmdline" 2>/dev/null)" || continue
    case "$cmd" in
      *server.mjs* | *telegram.mjs* | *launch.mjs*) kill -9 "$pid" 2>/dev/null || true ;;
    esac
  done
}
stop_forge() {
  local node
  node="$(node_of "$app")"
  if [ -f "$app/launch.mjs" ] && [ -n "$node" ]; then
    (cd "$app" && "$node" launch.mjs --stop >/dev/null 2>&1) || true
  fi
  if port_open; then
    kill_app_processes
  fi
  wait_port 0 20
}
start_forge() {
  local node
  node="$(node_of "$app")"
  [ -n "$node" ] || return 1
  (cd "$app" && nohup setsid "$node" launch.mjs --restart --no-browser >/dev/null 2>&1 &)
}
restore_old() {
  if [ ! -d "$old" ]; then
    port_open || start_forge || true
    return 1
  fi
  local name
  for name in "${keep[@]}"; do
    if [ -e "$app/$name" ] && [ ! -e "$old/$name" ]; then
      mv "$app/$name" "$old/$name" 2>/dev/null || true
    fi
  done
  if [ -d "$app" ]; then
    mv "$app" "$parent/app-failed-$$" 2>/dev/null || true
  fi
  if mv "$old" "$app"; then
    chmod +x "$app/bin/forge" 2>/dev/null || true
    start_forge || true
    if wait_http 35; then
      log "Rollback OK"
      return 0
    fi
  fi
  log "Rollback failed"
  return 1
}

log "Update to $version started. App: $app"
if [ ! -d "$stage" ]; then
  log "Stage folder not found"
  exit 1
fi
if [ ! -x "$app/node/bin/node" ] && ! command -v node >/dev/null 2>&1; then
  log "Old node runtime not found"
  exit 1
fi
if ! stop_forge; then
  log "Server did not stop"
  exit 1
fi
moved=0
for attempt in $(seq 1 12); do
  rm -rf "$old" 2>/dev/null || true
  if mv "$app" "$old" 2>/dev/null; then
    moved=1
    break
  fi
  sleep 0.5
done
if [ "$moved" != "1" ]; then
  log "Cannot move old app folder"
  start_forge || true
  exit 1
fi
if ! mv "$stage" "$app"; then
  log "Cannot move new app folder"
  restore_old || true
  exit 1
fi
for name in "${keep[@]}"; do
  if [ -e "$old/$name" ]; then
    rm -rf "$app/$name" 2>/dev/null || true
    mv "$old/$name" "$app/$name" || log "Cannot keep $name"
  fi
done
chmod +x "$app/bin/forge" "$app/update.sh" 2>/dev/null || true
start_forge || true
if wait_http 45; then
  log "Update to $version OK"
  rm -rf "$old" "$tmp" 2>/dev/null || true
else
  log "New Forge did not start"
  restore_old || true
fi
