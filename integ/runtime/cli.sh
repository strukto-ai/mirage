#!/usr/bin/env bash
# Drive the runtime JSON suites through the CLI and daemon of both
# languages: the same cases integ/runtime/run.{py,ts} execute in
# process, here built from a generated workspace yaml (`mirage
# workspace create`) and executed with `mirage shell`. This is the
# yaml -> daemon -> CLI construction path: entry captures, config
# blocks, the route program, workspace, mount and profile
# command_limits, the workspace max_memory, code_mode and network, and the per-line --machine
# argument.
#
# Cases whose steps need the SDK surface (add_machine, rename, s3_put,
# read_op, profile, wait_job, facade — the last calls ws.vfs directly) or a runner-local
# test runtime (echobox, named as a string or a mapping, or registered
# through world.register_runtimes), generated file catalogs, runner-local
# code policies (world.policies), or non-ram mounts are skipped as sdk-only,
# as is a case that states why it must be in `sdk_only`. Expect semantics: exit and
# stdout are exact, stderr is a containment check (the CLI owns its
# stderr framing), and the SDK-side expectations (ops_contain,
# ops_absent, ops_count, value) are not checked because the op log has no CLI
# entry point.
#
# A yaml file is any JSON document here: YAML is a superset of JSON,
# so the driver emits the case world as JSON with jq and both loaders
# parse it; inline script sources become .py files next to the yaml.
#
# Usage: cli.sh "<py-cli>" "<ts-cli>" [suite ...]
set -uo pipefail

PY_CLI="${1:?python mirage cli command}"
TS_CLI="${2:?typescript mirage cli command}"
PY_LANES="${INTEG_RUNTIME_CLI_PY_LANES:-2}"
TS_LANES="${INTEG_RUNTIME_CLI_TS_LANES:-2}"
PORT_BASE="${INTEG_RUNTIME_CLI_PORT_BASE:-8791}"
for var in PY_LANES TS_LANES PORT_BASE; do
  value="${!var}"
  if [[ ! "$value" =~ ^[0-9]+$ ]]; then
    echo "$var must be a nonnegative decimal integer" >&2
    exit 2
  fi
  # Strip leading zeros and reject oversized values before Bash arithmetic.
  value="${value#"${value%%[!0]*}"}"
  if [ "${#value}" -gt 5 ]; then
    echo "$var exceeds the port range" >&2
    exit 2
  fi
  printf -v "$var" '%d' "$((10#${value:-0}))"
done
if ((PY_LANES + TS_LANES == 0 || PORT_BASE < 1 || PORT_BASE + PY_LANES + TS_LANES - 1 > 65535)); then
  echo "At least one CLI lane is required, with ports in 1..65535" >&2
  exit 2
fi
ONLY_SUITES=("${@:3}")
SUITE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INTEG_DIR="$(dirname "$SUITE_DIR")"
# The integ/tools folders that hold runtime suites (integ/tools/README.md).
TOOL_SUITES=(code_mode functions mcp_stdio script)
STRICT="${INTEG_RUNTIME_STRICT:-0}"

pass=0
fail=0
skipped=0
failures=()

requirement_met() {
  local req="$1"
  local var
  case "$req" in
    env:*)
      var="${req#env:}"
      [ -n "${!var:-}" ] ;;
    s3) return 1 ;;
    *) echo "unknown requirement: $req" >&2; return 1 ;;
  esac
}

# The runtime table run.py and run.ts keep: the guest language of each
# runtime a case's `runtimes` may name (null for a sandbox, which runs whole
# lines), the line head a program runs under, per host what the runtime
# needs (absent: not on that host; e2b is python's only, see the README),
# the world entry it is built from, the machine provider each of Mirage's own
# runtimes runs on when not in process, and the runtimes an unmet requirement
# skips even under INTEG_RUNTIME_STRICT.
RUNTIMES='{
  "language": {"monty": "python", "wasi": "python", "pyodide": "python", "quickjs": "js",
    "local": "python", "sandlock": "python", "docker": null, "ssh": null, "e2b": null,
    "smolvm": null, "microsandbox": null, "apple_container": null, "kubernetes": null},
  "head": {"python": "python3 -c", "js": "node -e"},
  "requires": {
    "python": {"monty": [], "wasi": ["env:MIRAGE_WASI_HOME"], "quickjs": ["env:MIRAGE_QUICKJS_HOME"],
      "local": [], "sandlock": ["env:MIRAGE_INTEG_SANDLOCK"],
      "docker": ["env:MIRAGE_INTEG_DOCKER_CONTAINER"], "ssh": ["env:MIRAGE_INTEG_SSH_HOST"],
      "e2b": ["env:MIRAGE_INTEG_E2B_SANDBOX"], "smolvm": ["env:MIRAGE_INTEG_SMOLVM_MACHINE"],
      "microsandbox": ["env:MIRAGE_INTEG_MICROSANDBOX_SANDBOX"],
      "apple_container": ["env:MIRAGE_INTEG_APPLE_CONTAINER"],
      "kubernetes": ["env:MIRAGE_INTEG_KUBERNETES_POD"]},
    "typescript": {"monty": [], "pyodide": [], "quickjs": ["env:MIRAGE_QUICKJS_HOME"],
      "local": [], "sandlock": ["env:MIRAGE_INTEG_SANDLOCK"],
      "docker": ["env:MIRAGE_INTEG_DOCKER_CONTAINER"], "ssh": ["env:MIRAGE_INTEG_SSH_HOST"],
      "smolvm": ["env:MIRAGE_INTEG_SMOLVM_MACHINE"],
      "microsandbox": ["env:MIRAGE_INTEG_MICROSANDBOX_SANDBOX"],
      "apple_container": ["env:MIRAGE_INTEG_APPLE_CONTAINER"],
      "kubernetes": ["env:MIRAGE_INTEG_KUBERNETES_POD"]}
  },
  "entry": {
    "sandlock": {"captures": ["python3", "node", "@external"]},
    "docker": {"captures": ["@line"], "config": {"container": "${MIRAGE_INTEG_DOCKER_CONTAINER}"}},
    "ssh": {"captures": ["@line"], "config": {"host": "${MIRAGE_INTEG_SSH_HOST}", "port": 2222,
      "username": "${MIRAGE_INTEG_SSH_USERNAME}", "identity_file": "${MIRAGE_INTEG_SSH_KEY}"}},
    "e2b": {"captures": ["@line"], "config": {"sandbox_id": "${MIRAGE_INTEG_E2B_SANDBOX}"}},
    "smolvm": {"captures": ["@line"], "config": {"machine": "${MIRAGE_INTEG_SMOLVM_MACHINE}"}},
    "microsandbox": {"captures": ["@line"], "config": {"sandbox": "${MIRAGE_INTEG_MICROSANDBOX_SANDBOX}"}},
    "apple_container": {"captures": ["@line"], "config": {"container": "${MIRAGE_INTEG_APPLE_CONTAINER}"}},
    "kubernetes": {"captures": ["@line"], "config": {"pod": "${MIRAGE_INTEG_KUBERNETES_POD}"}}
  },
  "engine": {"local": "host"},
  "optional": ["sandlock", "e2b", "smolvm", "microsandbox", "apple_container", "kubernetes"],
  "machines": ["docker", "ssh", "e2b", "smolvm", "microsandbox", "apple_container", "kubernetes"]
}'

# The case once per runtime it names on this host, one JSON per line (a case
# without `runtimes` is printed as it is), as run.py `_for_runtime` builds
# them: a step's `program`, `script` or `command` map picks the runtime's
# language (a step without it is left out), as does an `expect` keyed by
# language, a parallel step keeps the branches that run there, `expect_on`
# keyed by the runtime, then by `runtime@host`, then by `ram` and
# `runtime@ram` (every mount here is RAM: this is a case's ram variant), is
# merged over `expect`, and the world runs the runtime on a machine of its
# name, from its table entry with the case's `entry` laid over it, beside the
# case's `also_machines`, each capturing what `also_entries` names for it,
# with that entry's `config` laid over its own; a `tools` entry that names
# no machine runs on the runtime's.
# INTEG_RUNTIMES (comma separated) keeps only the runtimes it names.
runtime_variants() {
  local case_json="$1" host="$2"
  jq -c --arg h "$host" --arg only "${INTEG_RUNTIMES:-}" --argjson t "$RUNTIMES" '
    def for_lang($lang):
      if has("parallel") then
        .parallel = [.parallel[] | for_lang($lang)]
        | select(.parallel | length > 0)
        | .guest = any(.parallel[]; .guest)
      elif $lang == null then .
      elif has("program") then
        select(.program[$lang] != null)
        | del(.program) + {command: ($t.head[$lang] + " " + (.program[$lang] | @sh)), guest: true}
      elif (.script | type) == "object" then
        select(.script[$lang] != null)
        | . + {command: $t.head[$lang], script: .script[$lang], guest: true}
      elif (.command | type) == "object" then
        select(.command[$lang] != null)
        | . + {command: .command[$lang], guest: true}
      else . end
      | if (.guest == true) and ((.expect // {}) | has("python") or has("js"))
        then .expect = (.expect[$lang] // {}) else . end;
    def overlay($keys):
      .expect = ((.expect // {}) + ([$keys[] as $k | (.expect_on // {})[$k] // {}] | add // {}))
      | if has("parallel") then .parallel |= map(overlay($keys)) else . end;
    def unmark: del(.guest) | if has("parallel") then .parallel |= map(unmark) else . end;
    if has("runtimes") | not then . else
      . as $c
      | $c.runtimes[]
      | select($t.requires[$h][.] != null)
      | . as $r
      | select($only == "" or (($only | split(",")) | index($r)) != null)
      | $t.language[$r] as $lang
      | ($t.entry[$r] // {}) as $base
      | ($c.entry // {}) as $over
      | [$c.steps[] | for_lang($lang) | overlay([$r, $r + "@" + $h, "ram", $r + "@ram"])]
        as $steps
      | select($lang == null or any($steps[]; .guest))
      | (($base.config // {}) + ($over.config // {})) as $config
      | ($over.captures // $base.captures) as $captures
      | ((if ($t.machines | index($r)) != null then {provider: $r} + $config
          elif $r == "sandlock" then {provider: "host", sandbox: $config}
          elif $t.engine[$r] != null then {provider: $t.engine[$r]} + $config
          else {provider: "in_process", runtime: $r} + $config end)
         + (if $captures != null then {captures: $captures} else {} end)) as $spec
      | ({($r): $spec}
         + ([($c.also_machines // [])[] | {key: ., value: ({provider: $r} + $config + {captures: []})}]
           | from_entries)
         | reduce ($c.also_entries // [])[] as $e
             (.; .[$e.machine] += ($e.config // {}) | .[$e.machine].captures = $e.captures))
        as $machines
      | $c + {
          id: ($c.id + "@" + $r),
          world: (($c.world // {}) | .machines = ($machines + (.machines // {}))
            | if .tools then .tools |= map_values({machine: $r} + .) else . end),
          steps: ($steps | map(unmark)),
          requires: (($c.requires // []) + $t.requires[$h][$r]),
          optional: ($t.optional | index($r) != null)
        }
    end' <<<"$case_json"
}

# Whether this case can run over the CLI at all. Worlds carrying code
# policies (runner-local Policy classes) or a failing mount (a runner-local
# VFS) cannot cross the yaml/daemon boundary, and read_op steps need the
# SDK dispatcher.
cli_expressible() {
  local case_json="$1"
  jq -e '
    (has("sdk_only") | not)
    and ((.world.mounts // {"/ram": {"vfs": "ram"}})
      | to_entries | all(.value.vfs == "ram"))
    and (((.world.mounts // {}) | to_entries) | all(.value.generated_files == null))
    and (((.world.mounts // {}) | to_entries) | all(.value.failing == null))
    and (.world.read_control == null)
    and (((.world.builtin_clis // []) | length) == 0)
    and (.world.vfs_md == null)
    and (((.world.policies // []) | length) == 0)
    and (((.world.machines // {}) | to_entries | map(select(.value.runtime == "echobox")) | length) == 0)
    and (((.world.register_runtimes // {}) | length) == 0)
    and (([(.steps // [])[] | ., (.parallel // [])[]] | map(select(has("add_machine") or has("add_policies") or has("rename") or has("s3_put") or has("read_op") or has("facade") or has("profile") or has("wait_job") or has("handle"))) | length) == 0)
  ' >/dev/null <<<"$case_json"
}

# Emit the workspace yaml (as JSON) for a case world, extracting any
# inline script sources into files under $2.
write_world_yaml() {
  local world_json="$1" work="$2"
  local src policy
  policy=$(jq -r '.route_policy.script // empty' <<<"$world_json")
  if [ -n "$policy" ]; then
    printf '%s' "$policy" > "$work/policy.py"
    world_json=$(jq --arg p "$work/policy.py" '.route_policy.script = $p' <<<"$world_json")
  fi
  # A script CLI's program becomes a file the yaml `tools:` block points
  # at, the same build-context shape a deployment writes by hand; the
  # extension carries the language the runner passed inline.
  local cli ext
  while IFS= read -r cli; do
    [ -n "$cli" ] || continue
    # A functions file is written out the same way, under its own key.
    if [ "$(jq -r --arg n "$cli" '.clis[$n] | has("functions")' <<<"$world_json")" = "true" ]; then
      src=$(jq -r --arg n "$cli" '.clis[$n].functions' <<<"$world_json")
      printf '%s' "$src" > "$work/functions_$cli.py"
      world_json=$(jq --arg n "$cli" --arg p "$work/functions_$cli.py" \
        '.clis[$n].functions = $p' <<<"$world_json")
      continue
    fi
    src=$(jq -r --arg n "$cli" '.clis[$n].script' <<<"$world_json")
    ext=$([ "$(jq -r --arg n "$cli" '.clis[$n].language // "python"' <<<"$world_json")" = "js" ] && echo js || echo py)
    printf '%s' "$src" > "$work/cli_$cli.$ext"
    world_json=$(jq --arg n "$cli" --arg p "$work/cli_$cli.$ext" \
      '.clis[$n] = ((.clis[$n] | del(.script, .language)) + {script: $p})' \
      <<<"$world_json")
  done < <(jq -r '(.clis // {}) | keys[]' <<<"$world_json")
  jq '{mode: "EXEC",
       mounts: ((.mounts // {"/ram": {"vfs": "ram"}})
         | map_values({vfs: .vfs}
             + (if .mode then {mode: .mode} else {} end)
             + (if .config then {config: .config} else {} end)
             + (if .limits then {command_limits: .limits} else {} end)))}
      + (if .command_limits then {command_limits: .command_limits} else {} end)
      + (if has("max_memory") then {max_memory: .max_memory} else {} end)
      + (if has("code_mode") then {code_mode: .code_mode} else {} end)
      + (if has("network") then {network: .network} else {} end)
      + (if .profiles then {profiles: .profiles} else {} end)
      + (if .profile then {profile: .profile} else {} end)
      + (if .machines then {machines: .machines} else {} end)
      + (if .route_policy then {route_policy: .route_policy} else {} end)
      + (if .clis or .tools then {tools: (((.clis // {}) | map_values(
          {source: (if has("functions") then {functions} else {script} end)}
          + (if has("code_mode") then {interfaces: {code_mode}} else {} end)
          + del(.functions, .script, .code_mode))) + (.tools // {}))} else {} end)' \
    <<<"$world_json" > "$work/ws.yaml"
}

# Run one step's line through the CLI, leaving its exit code and its own
# stdout and stderr (unwrapped from the CLI's JSON envelope) in $3.
exec_step() {
  local cli="$1" step="$2" dir="$3"
  shift 3
  local cmd script machine
  cmd=$(jq -r '.command' <<<"$step")
  script=$(jq -r '.script // empty' <<<"$step")
  if [ -n "$script" ]; then
    cmd+=" $(jq -Rrs '@sh' "$SUITE_DIR/../fixtures/runtime/$script")"
  fi
  local args=("$@" --json -c "$cmd")
  machine=$(jq -r '.machine // empty' <<<"$step")
  [ -n "$machine" ] && args+=(--machine "$machine")
  if jq -e 'has("stdin")' >/dev/null <<<"$step"; then
    jq -j '.stdin' <<<"$step" > "$dir/stdin.bin"
  else
    : > "$dir/stdin.bin"
  fi
  $cli "${args[@]}" < "$dir/stdin.bin" > "$dir/got.out" 2> "$dir/got.err"
  echo $? > "$dir/exit"
  # Explicit --json captures a JSON envelope on both hosts; unwrap the
  # command's own streams from it (raw output stays the fallback
  # for CLI-level errors).
  if jq -e 'has("exit_code")' "$dir/got.out" >/dev/null 2>&1; then
    jq -j '.stdout // ""' "$dir/got.out" > "$dir/got.stdout"
    jq -j '.stderr // ""' "$dir/got.out" > "$dir/got.stderr"
  else
    cp "$dir/got.out" "$dir/got.stdout"
    cp "$dir/got.err" "$dir/got.stderr"
  fi
}

# A step still running after this many seconds has its wait printed.
STUCK_STEP_SECONDS="${STUCK_STEP_SECONDS:-120}"

# Print what a step still running after STUCK_STEP_SECONDS waits on, while
# it waits: its workspace's lines and processes as the daemon keeps them,
# the end of the daemon's log, and the processes in the box with who holds
# their stdin (stdin-holders.sh). The CLI's own timeout ends a hung step at
# five minutes with nothing but "fetch failed"; this names the side it hung
# on before then. Ended early by a TERM once the step is done.
watch_step() {
  local cli="$1" wsid="$2" label="$3" sleeper
  sleep "$STUCK_STEP_SECONDS" &
  sleeper=$!
  trap 'kill "$sleeper" 2>/dev/null; exit 0' TERM
  wait "$sleeper" || return 0
  {
    echo "--- $label: still running after ${STUCK_STEP_SECONDS}s"
    $cli workspace list-lines -w "$wsid" </dev/null 2>&1
    $cli workspace list-processes -w "$wsid" </dev/null 2>&1
    echo "--- the last 40 lines of $MIRAGE_HOME/daemon.log"
    tail -n 40 "$MIRAGE_HOME/daemon.log" 2>&1
    bash "$SUITE_DIR/stdin-holders.sh" 2>&1
  } >&2
}

# Check what exec_step left in $3 against an expect block, adding one
# failure line (labelled $1) per mismatch; fails when any was added.
check_step() {
  local label="$1" expect="$2" dir="$3" got_exit ok=0
  got_exit=$(cat "$dir/exit")
  if jq -e 'has("throws_contains")' >/dev/null <<<"$expect"; then
    local want
    want=$(jq -r '.throws_contains' <<<"$expect")
    if [ "$got_exit" -eq 0 ] || ! grep -qF "$want" "$dir/got.out" "$dir/got.err"; then
      failures+=("$label: expected an error containing '$want'")
      return 1
    fi
    return 0
  fi
  if jq -e 'has("exit")' >/dev/null <<<"$expect"; then
    local want_exit
    want_exit=$(jq -r '.exit' <<<"$expect")
    if [ "$got_exit" -ne "$want_exit" ]; then
      failures+=("$label: exit $got_exit, expected $want_exit: $(head -c 200 "$dir/got.stderr")")
      ok=1
    fi
  fi
  if jq -e 'has("stdout")' >/dev/null <<<"$expect"; then
    jq -j '.stdout' <<<"$expect" > "$dir/want.out"
    if ! cmp -s "$dir/want.out" "$dir/got.stdout"; then
      failures+=("$label: stdout '$(cat "$dir/got.stdout")', expected '$(cat "$dir/want.out")'")
      ok=1
    fi
  fi
  if jq -e 'has("stdout_contains")' >/dev/null <<<"$expect"; then
    local want_frag
    want_frag=$(jq -r '.stdout_contains' <<<"$expect")
    if ! grep -qF "$want_frag" "$dir/got.stdout"; then
      failures+=("$label: stdout missing '$want_frag'")
      ok=1
    fi
  fi
  # The CLI owns its stderr framing, so exact stderr expectations
  # degrade to containment here.
  local want_err key
  for key in stderr stderr_contains; do
    if jq -e --arg k "$key" 'has($k)' >/dev/null <<<"$expect"; then
      want_err=$(jq -r --arg k "$key" '.[$k]' <<<"$expect")
      if [ -n "$want_err" ] && ! grep -qF "$want_err" "$dir/got.stderr"; then
        failures+=("$label: stderr missing '$want_err': $(head -c 200 "$dir/got.stderr")")
        ok=1
      fi
    fi
  done
  return $ok
}

run_case() {
  local cli="$1" host="$2" suite="$3" case_json="$4" work="$5" lane="$6"
  local case_id wsid world_json session_id watcher
  case_id="$suite/$(jq -r '.id' <<<"$case_json")"
  # The suite is part of the id: two suites may share a case id. So are
  # the host and the lane: a machine run's tag is the workspace id and its
  # process number, and every lane shares the one container, so two
  # workspaces of one id would signal and list each other's programs. The
  # TypeScript server routes no path parameter past 100 characters, so the
  # head is the host's letter and the lane (p0, t1) in place of a prefix. A
  # workspace id takes letters, digits, dots and dashes, so the suite's
  # folders, a mode's `+` and a variant's `@runtime` are spelled out.
  wsid=$(printf '%s%s-%s-%s' "${host:0:1}" "$lane" "$suite" "$(jq -r '.id' <<<"$case_json")" \
    | sed 's/+/plus/g' | tr '/_@' '---')
  world_json=$(jq -c '.world // {}' <<<"$case_json")
  write_world_yaml "$world_json" "$work"

  if jq -e 'has("build_error")' >/dev/null <<<"$case_json"; then
    local want
    want=$(jq -r '.build_error.http_contains // .build_error.contains' <<<"$case_json")
    if $cli workspace create "$work/ws.yaml" --id "$wsid" \
        >"$work/create.out" 2>&1 </dev/null; then
      failures+=("$case_id: expected workspace create to fail")
      $cli workspace delete "$wsid" >/dev/null 2>&1 </dev/null || true
      return 1
    fi
    if ! grep -qF "$want" "$work/create.out"; then
      failures+=("$case_id: create error missing '$want': $(head -c 300 "$work/create.out")")
      return 1
    fi
    return 0
  fi

  if ! $cli workspace create "$work/ws.yaml" --id "$wsid" \
      >"$work/create.out" 2>&1 </dev/null; then
    failures+=("$case_id: workspace create failed: $(head -c 300 "$work/create.out")")
    return 1
  fi

  local workspace_args=(-w "$wsid")
  session_id=$(jq -r '.session_id // empty' <<<"$world_json")
  if [ -n "$session_id" ]; then
    if ! $cli workspace session create -w "$wsid" -s "$session_id" \
        >"$work/session.out" 2>&1 </dev/null; then
      failures+=("$case_id: session create failed: $(head -c 300 "$work/session.out")")
      $cli workspace delete "$wsid" >/dev/null 2>&1 </dev/null || true
      return 1
    fi
    workspace_args+=(--session "$session_id")
  fi

  # One CLI call seeds the workspace and creates missing parents. Keep the
  # contents in JSON so empty files and trailing newlines survive together.
  local files
  if ! files=$(jq -c '[
    (.mounts // {} | to_entries[]) as $mount
    | ($mount.value.files // {}) as $files | ($files | keys[]) as $name
    | {path: (($mount.key | rtrimstr("/")) + "/" + $name), content: $files[$name]}
  ]' <<<"$world_json"); then
    failures+=("$case_id: invalid mount files")
    $cli workspace delete "$wsid" >/dev/null 2>&1 </dev/null || true
    return 1
  fi
  if [ "$files" != '[]' ] && ! $cli workspace tools write "${workspace_args[@]}" \
      --files - <<<"$files" >"$work/seed.out" 2>&1; then
    failures+=("$case_id: seed failed: $(head -c 300 "$work/seed.out")")
    $cli workspace delete "$wsid" >/dev/null 2>&1 </dev/null || true
    return 1
  fi

  local shell_args=(shell "${workspace_args[@]}")
  local steps step index=0 branches k sid ok=0
  steps=$(jq -c '.steps[]' <<<"$case_json")
  while IFS= read -r step; do
    if jq -e 'has("parallel")' >/dev/null <<<"$step"; then
      # Each branch on a session of its own, all at once, as run.py's
      # `_run_parallel` runs them; each is checked once all have ended.
      branches=$(jq '.parallel | length' <<<"$step")
      local pids=()
      for ((k = 0; k < branches; k++)); do
        sid="parallel-$index-$k"
        if ! $cli workspace session create -w "$wsid" -s "$sid" \
            >"$work/session.out" 2>&1 </dev/null; then
          failures+=("$case_id step[$index]: session create failed: $(head -c 300 "$work/session.out")")
          ok=1
          continue
        fi
        mkdir -p "$work/parallel-$k"
        exec_step "$cli" "$(jq -c ".parallel[$k]" <<<"$step")" "$work/parallel-$k" \
          shell -w "$wsid" --session "$sid" &
        pids+=($!)
      done
      for k in "${pids[@]}"; do wait "$k"; done
      for ((k = 0; k < branches; k++)); do
        [ -f "$work/parallel-$k/exit" ] || continue
        check_step "$case_id step[$index].parallel[$k]" \
          "$(jq -c ".parallel[$k].expect // {}" <<<"$step")" "$work/parallel-$k" || ok=1
      done
    else
      watch_step "$cli" "$wsid" "$case_id step[$index]" &
      watcher=$!
      exec_step "$cli" "$step" "$work" "${shell_args[@]}"
      kill "$watcher" 2>/dev/null
      wait "$watcher" 2>/dev/null
      check_step "$case_id step[$index]" "$(jq -c '.expect // {}' <<<"$step")" "$work" || ok=1
    fi
    index=$((index + 1))
  done <<<"$steps"

  $cli workspace delete "$wsid" >/dev/null 2>&1 </dev/null || true
  return $ok
}

# The line naming a CLI's error: a python traceback prints it last and a
# node stack first, each with frames around it.
error_line() {
  grep -m1 -E '^[A-Za-z.]*(Error|Exception|Unreachable)\b' "$1" || tail -n 1 "$1"
}

run_host() {
  local cli="$1" host="$2" port="$3" lane="$4"
  local home work
  home="$(mktemp -d "/tmp/rt-cli-$host-$lane-home.XXXXXX")"
  work="$(mktemp -d "/tmp/rt-cli-$host-$lane-work.XXXXXX")"
  export MIRAGE_HOME="$home"
  unset MIRAGE_DAEMON_PORT MIRAGE_DAEMON_URL MIRAGE_ALLOWED_HOSTS \
    MIRAGE_AUTH_MODE 2>/dev/null || true
  $cli daemon config set port "$port" >/dev/null </dev/null

  # The CLI spawns its daemon on the first create and gives it 5 s to answer.
  # On a busy runner the python daemon takes longer, and the lane's first
  # case failed on that alone. One throwaway create starts it; a create that
  # gave up still left the daemon starting, so wait for it to answer instead
  # of spawning another. A create that failed is printed either way, and a
  # daemon that never answers fails the lane.
  write_world_yaml '{}' "$work"
  local warm_created=1 ready=0 tries
  $cli workspace create "$work/ws.yaml" --id rt-warm >"$work/warm.out" 2>&1 </dev/null \
    || warm_created=0
  for tries in $(seq 1 60); do
    if $cli workspace list >/dev/null 2>"$work/warm_list.err" </dev/null; then
      ready=1
      break
    fi
    sleep 1
  done
  if [ "$warm_created" = 0 ]; then
    echo "note $host lane $lane: warm-up create failed: $(error_line "$work/warm.out")"
  fi
  if [ "$ready" = 0 ]; then
    failures+=("$host lane $lane: daemon never answered after 60 s: $(error_line "$work/warm_list.err")")
    fail=$((fail + 1))
  elif [ "$warm_created" = 1 ] && \
      ! $cli workspace delete rt-warm >"$work/warm.out" 2>&1 </dev/null; then
    echo "note $host lane $lane: warm-up delete failed: $(error_line "$work/warm.out")"
  fi

  local file suite suite_json requires unmet only claim granted
  while IFS= read -r file <&3; do
    suite="${file#*/}"
    suite="${suite%.json}"
    if [ "${#ONLY_SUITES[@]}" -gt 0 ]; then
      local picked=0
      for only in "${ONLY_SUITES[@]}"; do
        if [ "$suite" = "$only" ] || [[ "$suite" == "$only/"* ]]; then picked=1; fi
      done
      [ "$picked" = 1 ] || continue
    fi
    # Whichever of the host's lanes reaches a suite first runs it: mkdir
    # either creates the claim or fails because another lane already did.
    # Any other failure can drop the suite, so it counts. Each attempt lands
    # in claims.log to detect a suite granted to multiple lanes.
    claim="$RESULT_DIR/claims/$host-${suite//\//-}"
    mkdir "$claim" 2>/dev/null
    granted=$?
    printf '%s %s %s %s %s\n' "${EPOCHREALTIME:-$(date +%s)}" "$host" "$suite" \
      "$lane" "$([ "$granted" = 0 ] && echo granted || echo taken)" \
      >> "$RESULT_DIR/claims.log"
    if [ "$granted" != 0 ]; then
      if [ ! -d "$claim" ]; then
        failures+=("$host/$suite: could not claim the suite")
        fail=$((fail + 1))
      fi
      continue
    fi
    suite_json=$(cat "$INTEG_DIR/$file")
    requires=$(jq -r --arg h "$host" \
      '(.requires // []) | if type == "array" then . else (.[$h] // []) end | .[]' \
      <<<"$suite_json")
    unmet=""
    for req in $requires; do
      requirement_met "$req" || unmet="$unmet $req"
    done
    if [ -n "$unmet" ]; then
      if [ "$STRICT" == "1" ] && \
          [ "$(jq -r '.optional // false' <<<"$suite_json")" != "true" ]; then
        failures+=("$host/$suite: unmet requirements$unmet (INTEG_RUNTIME_STRICT=1)")
        fail=$((fail + 1))
      else
        echo "skip $host/$suite (unmet:$unmet)"
        skipped=$((skipped + 1))
      fi
      continue
    fi
    # sandbox/mounts serves fixed prefixes over sshfs in the one container,
    # and a machine refuses a second workspace serving a prefix, so the
    # hosts take turns at that suite. A lane that exits holding the turn
    # gives it back, and a turn that never comes fails the suite.
    local mounts_lock="" waited=0 lock_err
    if [ "$suite" = sandbox/mounts ]; then
      mounts_lock="$RESULT_DIR/claims/sandbox-mounts-lock"
      until lock_err=$(LC_ALL=C mkdir "$mounts_lock" 2>&1); do
        if [[ "$lock_err" != *"File exists"* ]] || [ "$waited" -ge 300 ]; then
          failures+=("$host/$suite: never got its turn at the container's mounts: $lock_err")
          fail=$((fail + 1))
          continue 2
        fi
        sleep 1
        waited=$((waited + 1))
      done
      trap "rmdir '$mounts_lock' 2>/dev/null" EXIT
    fi
    # The per-host logs print only after both hosts finish, so a suite's
    # cost is not otherwise recoverable from the run.
    local suite_t0=$SECONDS
    local listed case_json case_id
    while IFS= read -r listed; do
      if ! jq -e --arg h "$host" \
          '(.hosts // ["python", "typescript"]) | index($h)' \
          >/dev/null <<<"$listed"; then
        continue
      fi
      while IFS= read -r case_json; do
        case_id=$(jq -r '.id' <<<"$case_json")
        unmet=""
        for req in $(jq -r '(.requires // [])[]' <<<"$case_json"); do
          requirement_met "$req" || unmet="$unmet $req"
        done
        if [ -n "$unmet" ]; then
          if [ "$STRICT" == "1" ] && \
              [ "$(jq -r '.optional // false' <<<"$case_json")" != "true" ]; then
            failures+=("$host/$suite/$case_id: unmet requirements$unmet (INTEG_RUNTIME_STRICT=1)")
            fail=$((fail + 1))
          else
            echo "skip $host/$suite/$case_id (unmet:$unmet)"
            skipped=$((skipped + 1))
          fi
          continue
        fi
        if ! cli_expressible "$case_json"; then
          echo "skip $host/$suite/$case_id (sdk-only)"
          skipped=$((skipped + 1))
          continue
        fi
        if run_case "$cli" "$host" "$suite" "$case_json" "$work" "$lane"; then
          echo "ok $host/$suite/$case_id"
          pass=$((pass + 1))
        else
          echo "FAIL $host/$suite/$case_id"
          fail=$((fail + 1))
        fi
      done < <(runtime_variants "$listed" "$host")
    done < <(jq -c '.cases[]' <<<"$suite_json")
    if [ -n "$mounts_lock" ]; then
      rmdir "$mounts_lock"
      trap - EXIT
    fi
    echo "suite $host/$suite $((SECONDS - suite_t0))s"
  done 3< <(
    cd "$INTEG_DIR" &&
      find runtime "${TOOL_SUITES[@]/#/tools/}" -name '*.json' |
      sort |
      awk '$0 == "runtime/sandbox/mounts.json" { print; next } { rest[n++] = $0 } END { for (i = 0; i < n; i++) print rest[i] }'
  )

  $cli daemon stop >/dev/null 2>&1 </dev/null || true
  sleep 1

  # Each lane runs in its own subshell, so its tally has to leave through
  # the filesystem: a subshell's variables die with it.
  printf '%s %s %s\n' "$pass" "$fail" "$skipped" > "$RESULT_DIR/$host.$lane.tally"
  : > "$RESULT_DIR/$host.$lane.failures"
  for line in "${failures[@]:-}"; do
    [ -n "$line" ] && printf '%s\n' "$line" >> "$RESULT_DIR/$host.$lane.failures"
  done
}

# Every lane is independent: its own daemon port and MIRAGE_HOME, and only
# ram mounts reach the CLI (see cli_expressible), so no two share a store.
# The docker container is the one thing the lanes do share: each lane's
# workspace ids are its own, so their runs' processes stay apart, and the
# hosts take turns at sandbox/mounts. Two lanes per
# host keep a 4-core runner busy, where one host's suites in a row left the
# longest step of the integ workflow waiting on a single process.
RESULT_DIR="$(mktemp -d "/tmp/rt-cli-results.XXXXXX")"
mkdir "$RESULT_DIR/claims"
: > "$RESULT_DIR/claims.log"
hosts=(python typescript)
clis=("$PY_CLI" "$TS_CLI")
lane_counts=("$PY_LANES" "$TS_LANES")

pids=()
port="$PORT_BASE"
for i in "${!hosts[@]}"; do
  host="${hosts[i]}"
  for ((lane = 0; lane < lane_counts[i]; lane++)); do
    (run_host "${clis[i]}" "$host" "$port" "$lane") \
      > "$RESULT_DIR/$host.$lane.log" 2>&1 &
    pids+=($!)
    port=$((port + 1))
  done
done
for pid in "${pids[@]}"; do
  wait "$pid"
done

# Printed per lane rather than interleaved, which is what makes a failure
# readable: the lanes would otherwise write over each other's lines.
for i in "${!hosts[@]}"; do
  host="${hosts[i]}"
  for ((lane = 0; lane < lane_counts[i]; lane++)); do
    echo "=== $host (lane $lane) ==="
    cat "$RESULT_DIR/$host.$lane.log"
  done
done

# A suite runs in one lane. Multiple lanes granted the same one still pass, as
# each case's workspace id carries its lane, so the warning and the claim
# attempts behind it are what show it.
for doubled in $(awk '$5 == "granted" {print $2 "/" $3}' "$RESULT_DIR/claims.log" | sort | uniq -d); do
  echo "::warning::$doubled was granted to multiple lanes"
  awk -v s="$doubled" '$2 "/" $3 == s' "$RESULT_DIR/claims.log"
done

pass=0
fail=0
skipped=0
failures=()
for i in "${!hosts[@]}"; do
  host="${hosts[i]}"
  for ((lane = 0; lane < lane_counts[i]; lane++)); do
    if [ ! -s "$RESULT_DIR/$host.$lane.tally" ]; then
      failures+=("$host lane $lane: no tally written (it died before finishing)")
      fail=$((fail + 1))
      continue
    fi
    read -r lane_pass lane_fail lane_skipped < "$RESULT_DIR/$host.$lane.tally"
    pass=$((pass + lane_pass))
    fail=$((fail + lane_fail))
    skipped=$((skipped + lane_skipped))
    while IFS= read -r line; do
      [ -n "$line" ] && failures+=("$line")
    done < "$RESULT_DIR/$host.$lane.failures"
  done
done

echo ""
echo "$pass passed, $fail failed, $skipped skipped"
for line in "${failures[@]:-}"; do
  [ -n "$line" ] && echo "  $line"
done
[ "$fail" -eq 0 ]
