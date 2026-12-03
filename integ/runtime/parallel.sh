#!/usr/bin/env bash
set -euo pipefail

: "${SUITES:?SUITES must contain the resolved suite names}"

# Each host's drivers take a case by making its directory in the host's
# folder here (INTEG_RUNTIME_CLAIMS), so a case runs in one of them.
claims="${RUNNER_TEMP:-/tmp}/integ-runtime-claims"

# Sandbox mounts serve fixed paths over sshfs in the one Docker
# container, which the CLI runner's step uses meanwhile, and a machine
# refuses a second server for a path; sandbox/asleep pauses that
# container. Python's run of those suites waits for the CLI step to
# finish.
python_driver='
  suites=()
  for suite in $SUITES; do
    case "$suite" in
      sandbox/mounts|sandbox/asleep) ;;
      *) suites+=("$suite") ;;
    esac
  done
  if [ "${#suites[@]}" -gt 0 ]; then
    ./python/.venv/bin/python integ/runtime/run.py "${suites[@]}"
  fi'
# MongoDB reseeds a shared database, and the suites that change the
# sandbox container go one host at a time. Defer those suites until
# Python exits.
typescript_driver='
  suites=()
  for suite in $SUITES; do
    case "$suite" in
      backend/mongodb|sandbox/mounts|sandbox/asleep) ;;
      *) suites+=("$suite") ;;
    esac
  done
  if [ "${#suites[@]}" -gt 0 ]; then
    cd integ
    pnpm exec tsx runtime/run.ts "${suites[@]}"
  fi'

case "${1:-}" in
  start)
    rm -rf "$claims"
    mkdir -p "$claims/python" "$claims/typescript"
    for host in python typescript; do
      driver="${host}_driver"
      INTEG_RUNTIME_CLAIMS="$claims/$host" \
        integ/scripts/background.sh start "json-$host" "${!driver}"
    done
    ;;
  wait)
    # The CLI runner's step has ended and its cores are idle, while a
    # driver that step starved still has most of its cases to run in one
    # process: the typescript one ran alone for three to eight minutes of
    # a leg. Each driver still at it gets a helper per spare core, which
    # takes the cases that stand alone off it.
    helpers=()
    count="${INTEG_RUNTIME_HELPERS:-$(($(getconf _NPROCESSORS_ONLN) - 1))}"
    for host in python typescript; do
      integ/scripts/background.sh running "json-$host" || continue
      driver="${host}_driver"
      for ((k = 0; k < count; k++)); do
        INTEG_RUNTIME_CLAIMS="$claims/$host" INTEG_RUNTIME_HELPER=1 \
          integ/scripts/background.sh start "json-$host-helper-$k" "${!driver}"
        helpers+=("json-$host-helper-$k")
      done
    done
    status=0
    integ/scripts/background.sh wait json-python || status=1
    integ/scripts/background.sh wait json-typescript || status=1
    for helper in ${helpers[@]+"${helpers[@]}"}; do
      integ/scripts/background.sh wait "$helper" || status=1
    done
    for suite in $SUITES; do
      case "$suite" in
        sandbox/mounts|sandbox/asleep)
          ./python/.venv/bin/python integ/runtime/run.py "$suite" || status=1
          ;;
      esac
    done
    for suite in $SUITES; do
      case "$suite" in
        backend/mongodb|sandbox/mounts|sandbox/asleep)
          (cd integ && pnpm exec tsx runtime/run.ts "$suite") || status=1
          ;;
      esac
    done
    exit "$status"
    ;;
  *)
    echo 'usage: parallel.sh start | wait' >&2
    exit 2
    ;;
esac
