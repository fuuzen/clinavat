/**
 * Project jobs: processes an agent starts to outlive its conversation, such as an experiment that runs for hours.
 * They run on the machine that runs the project's commands, in their own session, and hold neither the slot nor the
 * project lock. Their state stays there too, under $XDG_STATE_HOME/clinavat/jobs/<project>/<name>/: meta.json,
 * pid (process group and its start time, which tells a reused PID apart), log, and exit or stopped once it ends.
 *
 * Runners define this function for every command and export it to the command's shell; the Hub calls it the same way.
 * Status words: running, exited, stopped (by `stop`), lost (gone without a record, as after a reboot).
 */
export const projectJobsFunction = String.raw`clinavat-job() {
  local root="\${CLINAVAT_PROJECT_ROOT:-$PWD}" key
  key="$(printf '%s' "$root" | sha256sum)" || return 70
  local jobs="\${XDG_STATE_HOME:-$HOME/.local/state}/clinavat/jobs/\${key:0:16}"
  local usage='usage: clinavat-job start <name> -- <command> | list | logs <name> [lines] | stop <name>'
  _clinavat_job_json() {
    local value=$1
    value=\${value//\\/\\\\}; value=\${value//\"/\\\"}
    value=\${value//$'\n'/\\n}; value=\${value//$'\t'/\\t}; value=\${value//$'\r'/\\r}
    value=\${value//[$'\001'-$'\037']/}
    printf '"%s"' "$value"
  }
  _clinavat_job_alive() {
    local pid start stat fields
    read -r pid start 2>/dev/null <"$1/pid" || return 1
    stat="$(cat "/proc/$pid/stat" 2>/dev/null)" || return 1
    read -r -a fields <<<"\${stat##*) }"
    [[ "\${fields[19]:-}" == "$start" ]]
  }
  _clinavat_job_state() {
    local code finished
    if [[ -f "$1/exit" ]]; then read -r code finished <"$1/exit"; printf 'exited %s %s\n' "$code" "$finished"
    elif _clinavat_job_alive "$1"; then printf 'running\n'
    elif [[ -f "$1/stopped" ]]; then printf 'stopped - %s\n' "$(cat "$1/stopped")"
    else printf 'lost\n'; fi
  }
  _clinavat_job_prune() {
    local job
    for job in "$jobs"/*/; do
      [[ -d "$job" ]] || continue
      if ! _clinavat_job_alive "$job" && [[ -n "$(find "$job" -maxdepth 0 -mtime +7)" ]]; then rm -rf -- "$job"; fi
    done
  }
  _clinavat_job_named() {
    [[ "\${1:-}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || { printf 'clinavat-job: invalid job name\n%s\n' "$usage" >&2; return 64; }
  }
  local action=\${1:-}
  (($#)) && shift
  case "$action" in
    start)
      _clinavat_job_named "\${1:-}" || return
      local name=$1 job="$jobs/$1" text started id
      shift
      [[ "\${1:-}" == -- ]] && shift
      (($#)) || { printf '%s\n' "$usage" >&2; return 64; }
      if (($# == 1)); then text=$1; else printf -v text '%q ' "$@"; text=\${text% }; fi
      command -v setsid >/dev/null && [[ -d /proc/self ]] || { printf 'clinavat-job: this machine lacks setsid or /proc\n' >&2; return 69; }
      _clinavat_job_prune
      if [[ -d "$job" ]] && _clinavat_job_alive "$job"; then
        printf "clinavat-job: '%s' is already running; stop it first or pick another name\n" "$name" >&2; return 73
      fi
      rm -rf -- "$job" && mkdir -p -- "$job" || return 73
      started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
      id="$(date +%s%N)-$$-$RANDOM"
      printf '{"id":%s,"name":%s,"command":%s,"cwd":%s,"session":%s,"startedAt":%s}\n' "$(_clinavat_job_json "$id")" \
        "$(_clinavat_job_json "$name")" "$(_clinavat_job_json "$text")" "$(_clinavat_job_json "$PWD")" \
        "$(_clinavat_job_json "\${CLINAVAT_SESSION_ID:-}")" "$(_clinavat_job_json "$started")" >"$job/meta.json"
      setsid -f bash -c '
        stat="$(cat /proc/$$/stat)"; read -r -a fields <<<"\${stat##*) }"
        printf "%s %s\n" "$$" "\${fields[19]}" >"$1/pid"
        bash -lc "$2"
        code=$?
        printf "%s %s\n" "$code" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$1/exit.tmp" && mv -f "$1/exit.tmp" "$1/exit"
      ' clinavat-job "$job" "$text" </dev/null >>"$job/log" 2>&1
      local wait
      for wait in {1..30}; do [[ -s "$job/pid" ]] && break; sleep 0.1; done
      [[ -s "$job/pid" ]] || { printf "clinavat-job: '%s' did not start; see clinavat-job logs %s\n" "$name" "$name" >&2; return 70; }
      printf "clinavat-job: started '%s' (pid %s). Output: clinavat-job logs %s.%s\n" "$name" "$(cut -d' ' -f1 "$job/pid")" "$name" \
        "\${CLINAVAT_SESSION_ID:+ This conversation gets a message when it ends.}"
      ;;
    list)
      _clinavat_job_prune
      local job state json=false
      [[ "\${1:-}" == --json ]] && json=true
      for job in "$jobs"/*/; do
        [[ -f "$job/meta.json" ]] || continue
        state="$(_clinavat_job_state "$job")"
        if [[ "$json" == true ]]; then
          read -r status code finished <<<"$state"
          printf '{"meta":%s,"status":"%s","exitCode":%s,"finishedAt":%s}\n' "$(cat "$job/meta.json")" "$status" \
            "$([[ "$status" == exited ]] && printf '%s' "$code" || printf null)" \
            "$([[ -n "\${finished:-}" ]] && _clinavat_job_json "$finished" || printf null)"
        else
          printf '%-24s %s\n' "$(basename "$job")" "\${state/ - / }"
        fi
      done
      ;;
    logs)
      _clinavat_job_named "\${1:-}" || return
      [[ -f "$jobs/$1/meta.json" ]] || { printf "clinavat-job: no job named '%s'\n" "$1" >&2; return 66; }
      local lines=\${2:-100}
      [[ "$lines" =~ ^[0-9]+$ ]] && ((lines >= 1 && lines <= 5000)) || lines=100
      tail -n "$lines" "$jobs/$1/log" 2>/dev/null
      ;;
    stop)
      _clinavat_job_named "\${1:-}" || return
      local job="$jobs/$1" pid wait
      if [[ ! -d "$job" ]] || ! _clinavat_job_alive "$job"; then printf "clinavat-job: '%s' is not running\n" "$1" >&2; return 66; fi
      read -r pid _ <"$job/pid"
      date -u +%Y-%m-%dT%H:%M:%SZ >"$job/stopped"
      kill -TERM -- "-$pid" 2>/dev/null
      for wait in {1..100}; do _clinavat_job_alive "$job" || break; sleep 0.1; done
      _clinavat_job_alive "$job" && kill -KILL -- "-$pid" 2>/dev/null
      printf "clinavat-job: stopped '%s'\n" "$1"
      ;;
    *) printf '%s\n' "$usage" >&2; return 64 ;;
  esac
}
export -f clinavat-job`.replaceAll('\\${', '${');
