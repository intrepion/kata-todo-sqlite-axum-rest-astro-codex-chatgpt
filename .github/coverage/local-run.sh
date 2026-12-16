#!/usr/bin/env bash
set -euo pipefail
server_binary=$1
scratch=$(mktemp -d "${TMPDIR:-/tmp}/daymark-test.XXXXXXXX")
server_pid=
finish() {
  if [[ -n "$server_pid" ]]; then
    kill -TERM "$server_pid" 2>/dev/null || true
    wait "$server_pid" || true
  fi
  printf 'Test profile: %s\n' "$scratch"
}
trap finish EXIT

start() {
  local port
  port=$(node -e 'const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
  local -a data
  if [[ ${1:-} == default ]]; then
    mkdir -p "$scratch/default-data" "$scratch/home"
    data=(-u TODO_DB_PATH "XDG_DATA_HOME=$scratch/default-data" "HOME=$scratch/home")
  else
    data=("TODO_DB_PATH=$scratch/tasks.sqlite3")
  fi
  env "${data[@]}" TODO_PORT="$port" LLVM_PROFILE_FILE="$scratch/daymark-%p.profraw" \
    "$server_binary" >"$scratch/server-${1:-explicit}.log" 2>&1 &
  server_pid=$!
  export DAYMARK_URL="http://127.0.0.1:$port"
  for ((i=0;i<100;i++)); do
    kill -0 "$server_pid" 2>/dev/null || { cat "$scratch/server-${1:-explicit}.log"; return 1; }
    if curl --fail --silent --output /dev/null "$DAYMARK_URL/api/tasks"; then return 0; fi
    sleep .1
  done
  cat "$scratch/server-${1:-explicit}.log"; return 1
}
start
node .github/coverage/browser.mjs
node .github/coverage/api.mjs "$scratch"
kill -TERM "$server_pid"
wait "$server_pid"
server_pid=
start default
curl --fail --silent "$DAYMARK_URL/api/tasks" |
  node -e 'let text="";process.stdin.on("data", part=>text+=part);process.stdin.on("end",()=>require("node:assert/strict").deepEqual(JSON.parse(text).tasks, []));'
test "$(find "$scratch/default-data" -name todo-list.sqlite3 -type f | wc -l)" -eq 1
kill -INT "$server_pid"
wait "$server_pid"
server_pid=
printf 'Default data directory and Ctrl-C shutdown passed in isolated profile.\n'
printf 'preserve me\n' >"$scratch/parent-file"
if TODO_PORT=0 TODO_DB_PATH="$scratch/parent-file/tasks.sqlite3" LLVM_PROFILE_FILE="$scratch/daymark-%p.profraw" \
   "$server_binary" >"$scratch/server-blocked-parent.log" 2>&1; then
  printf 'Server unexpectedly started with an unavailable database directory.\n' >&2
  exit 1
fi
test "$(cat "$scratch/parent-file")" = 'preserve me'
test ! -e "$scratch/parent-file/tasks.sqlite3"
grep -q 'ToSqlConversionFailure' "$scratch/server-blocked-parent.log"
if [[ $# -gt 1 ]]; then
  llvm_bin=$2
  "$llvm_bin/llvm-profdata" merge -sparse "$scratch"/*.profraw -o "$scratch/daymark.profdata"
  mapfile -t sources < <(find "$PWD/server/src" -type f -name '*.rs' | sort)
  "$llvm_bin/llvm-cov" report "$server_binary" -instr-profile="$scratch/daymark.profdata" "${sources[@]}"
  "$llvm_bin/llvm-cov" export "$server_binary" -instr-profile="$scratch/daymark.profdata" -summary-only "${sources[@]}" >"$scratch/server-summary.json"
  node - "$scratch/server-summary.json" "${sources[@]}" <<'JS'
const assert = require('node:assert/strict');
const data = require(process.argv[2]).data[0];
assert.deepEqual(data.files.map(file => file.filename).sort(), process.argv.slice(3).sort());
for (const file of data.files) console.log(file.filename, JSON.stringify({ lines: file.summary.lines, branches: file.summary.branches }));
console.log(JSON.stringify({ authoredRust: data.files.length, lines: data.totals.lines, branches: data.totals.branches }, null, 2));
JS
fi
