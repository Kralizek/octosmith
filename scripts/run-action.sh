#!/usr/bin/env bash
set -euo pipefail

trim() {
  local value="$1"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  printf '%s' "$value"
}

mode="$(trim "${OCTOSMITH_MODE:-}")"
path="$(trim "${OCTOSMITH_PATH:-.}")"
resource="$(trim "${OCTOSMITH_RESOURCE:-}")"
format="$(trim "${OCTOSMITH_FORMAT:-text}")"
verbose="$(trim "${OCTOSMITH_VERBOSE:-false}")"
trace="$(trim "${OCTOSMITH_TRACE:-false}")"
include_secrets="$(trim "${OCTOSMITH_INCLUDE_SECRETS:-false}")"
events_output="$(trim "${OCTOSMITH_EVENTS_OUTPUT:-}")"
continue_on_conflict="$(trim "${OCTOSMITH_CONTINUE_ON_CONFLICT:-false}")"
retry_conflicts="$(trim "${OCTOSMITH_RETRY_CONFLICTS:-0}")"
retry_delay="$(trim "${OCTOSMITH_RETRY_DELAY:-}")"

deno_args=(--quiet --minimum-dependency-age 0)
if [[ -n "${OCTOSMITH_CLI_ENTRYPOINT:-}" ]]; then
  cli="$OCTOSMITH_CLI_ENTRYPOINT"
else
  version="$(deno eval --allow-read="$GITHUB_ACTION_PATH/packages/cli/deno.json" 'const manifest = JSON.parse(await Deno.readTextFile(Deno.args[0])); console.log(manifest.version);' "$GITHUB_ACTION_PATH/packages/cli/deno.json")"
  cli="jsr:@octosmith/cli@${version}"
fi

if [[ -z "$format" ]]; then
  format="text"
fi

case "$mode" in
  validate|plan|apply) ;;
  *)
    echo "::error::mode must be 'validate', 'plan', or 'apply'." >&2
    exit 1
    ;;
esac

case "$format" in
  text|json) ;;
  *)
    echo "::error::format must be either 'text' or 'json'." >&2
    exit 1
    ;;
esac

normalized_verbose="$(printf '%s' "$verbose" | tr '[:upper:]' '[:lower:]')"
normalized_trace="$(printf '%s' "$trace" | tr '[:upper:]' '[:lower:]')"
normalized_continue_on_conflict="$(printf '%s' "${continue_on_conflict:-false}" | tr '[:upper:]' '[:lower:]')"

case "$normalized_continue_on_conflict" in
  true)
    continue_on_conflict=true
    ;;
  false)
    continue_on_conflict=false
    ;;
  *)
    echo "::error::continue-on-conflict must be either 'true' or 'false'." >&2
    exit 1
    ;;
esac

if [[ -z "$retry_conflicts" ]]; then
  retry_conflicts=0
fi
if [[ ! "$retry_conflicts" =~ ^[0-9]+$ ]] || ((10#$retry_conflicts > 10)); then
  echo "::error::retry-conflicts must be an integer from 0 to 10." >&2
  exit 1
fi
retry_conflicts="$((10#$retry_conflicts))"

if [[ -n "$retry_delay" ]]; then
  if [[ ! "$retry_delay" =~ ^[0-9]+(ms|s|m)?$ ]]; then
    echo "::error::retry-delay must be a duration such as 30s, 2m or 500ms." >&2
    exit 1
  fi
  if [[ "$retry_conflicts" == "0" ]]; then
    echo "::error::retry-delay requires retry-conflicts." >&2
    exit 1
  fi
fi

case "$include_secrets" in
  true|false) ;;
  *)
    echo "::error::include-secrets must be either 'true' or 'false'." >&2
    exit 1
    ;;
esac

case "$normalized_verbose" in
  true)
    verbose=true
    ;;
  false)
    verbose=false
    ;;
  *)
    echo "::error::verbose must be either 'true' or 'false'." >&2
    exit 1
    ;;
esac

case "$normalized_trace" in
  true)
    trace=true
    ;;
  false)
    trace=false
    ;;
  *)
    echo "::error::trace must be either 'true' or 'false'." >&2
    exit 1
    ;;
esac

if [[ -z "$path" ]]; then
  path="."
fi

if [[ "$mode" == "validate" ]]; then
  if [[ "$include_secrets" == "true" ]]; then
    echo "::error::include-secrets is not supported for validate." >&2
    exit 1
  fi
  if [[ -n "$resource" ]]; then
    echo "::error::resource is not supported for validate." >&2
    exit 1
  fi
  if [[ "$verbose" == "true" ]]; then
    echo "::error::verbose is not supported for validate." >&2
    exit 1
  fi
  if [[ "$trace" == "true" ]]; then
    echo "::error::trace is not supported for validate." >&2
    exit 1
  fi
  if [[ -n "$events_output" ]]; then
    echo "::error::events-output is not supported for validate." >&2
    exit 1
  fi
fi

if [[ "$mode" != "apply" ]]; then
  if [[ "$continue_on_conflict" == "true" ]]; then
    echo "::error::continue-on-conflict is only supported for apply." >&2
    exit 1
  fi
  if [[ "$retry_conflicts" != "0" ]]; then
    echo "::error::retry-conflicts is only supported for apply." >&2
    exit 1
  fi
fi

if [[ "$mode" == "validate" ]]; then
  args=(template validate)
else
  args=("$mode")
fi
if [[ -n "$resource" ]]; then
  args+=("$resource")
fi
args+=(--path "$path" --format "$format")

if [[ "$include_secrets" == "true" ]]; then
  args+=(--include-secrets=true)
fi

if [[ "$verbose" == "true" ]]; then
  args+=(--verbose)
fi

if [[ "$trace" == "true" ]]; then
  args+=(--trace)
fi

if [[ -n "$events_output" ]]; then
  args+=(--events-output "$events_output")
fi

if [[ "$continue_on_conflict" == "true" ]]; then
  args+=(--continue-on-conflict)
fi

if [[ "$retry_conflicts" != "0" ]]; then
  args+=(--retry-conflicts "$retry_conflicts")
  if [[ -n "$retry_delay" ]]; then
    args+=(--retry-delay "$retry_delay")
  fi
fi

deno run "${deno_args[@]}" -A "$cli" "${args[@]}"
