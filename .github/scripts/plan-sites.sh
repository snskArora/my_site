#!/usr/bin/env bash
# Decides which sites this run builds (D84). Env: EVENT, FORCE, CODE_SHA, CONTENT_SHA (empty without a content branch).
# A site with "build": "incremental" whose code is unchanged since the live version gets an entry in bases (D92).
# Writes sites (JSON list), bases (JSON object: site -> image tag and content commit to start from), urls (space separated) and hosts (JSON list, for the cache purge) to $GITHUB_OUTPUT, or stdout.
set -euo pipefail
profiles=${PROFILES:-site/sites.json}
code_paths=(site .github/workflows/sites.yml .github/scripts)

say() {
  echo "$*" >&2
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then echo "- $*" >> "$GITHUB_STEP_SUMMARY"; fi
}

# Prints the first changed path between two commits, "unknown commit" if the old one is missing, nothing if unchanged.
changed() {
  local old=$1 new=$2
  shift 2
  if ! git rev-parse -q --verify "${old}^{commit}" > /dev/null; then echo "unknown commit ${old}"; return; fi
  git diff --no-renames --name-only "$old" "$new" -- "$@" | sed -n 1p
}

selected=()
bases='{}'
for site in $(jq -r 'keys[]' "$profiles"); do
  url=$(jq -r --arg s "$site" '.[$s].siteUrl' "$profiles")
  folder=$(jq -r --arg s "$site" '.[$s].section' "$profiles")
  mode=$(jq -r --arg s "$site" '.[$s].build // "full"' "$profiles")
  case "$mode" in
    full | incremental) ;;
    *) echo "::error::$site: \"build\" in $profiles must be full or incremental, got \"$mode\""; exit 1 ;;
  esac
  if [ "$EVENT" = pull_request ] || [ "${FORCE:-false}" = true ] || [ -z "${CONTENT_SHA:-}" ]; then
    say "$site: build ($EVENT$([ "${FORCE:-false}" = true ] && echo ', rebuild everything ticked')$([ -z "${CONTENT_SHA:-}" ] && echo ', no content branch'))"
    selected+=("$site")
    continue
  fi
  live=$(curl -fsS --max-time 15 -H 'Cache-Control: no-cache' "${url}/version.txt?t=$(date +%s%N)" 2> /dev/null || true)
  if ! [[ $live =~ ^[0-9]{14}-([0-9a-f]{7})-([0-9a-f]{7})$ ]]; then
    say "$site: build (live version unknown: '${live:0:40}')"
    selected+=("$site")
    continue
  fi
  old_code=${BASH_REMATCH[1]}
  old_content=${BASH_REMATCH[2]}
  code=$(changed "$old_code" "$CODE_SHA" "${code_paths[@]}")
  if [ -n "$code" ]; then
    say "$site: build (code changed since ${old_code}: ${code})"
    selected+=("$site")
    continue
  fi
  content=$(changed "$old_content" "$CONTENT_SHA" "$folder/")
  if [ -n "$content" ]; then
    base=$(git rev-parse -q --verify "${old_content}^{commit}" || true)
    if [ "$mode" = incremental ] && [ -n "$base" ] && [ "${live:0:4}" = "$(date -u +%Y)" ]; then
      bases=$(jq -c --arg s "$site" --arg t "${live%-*}" --arg c "$base" '. + {($s): {tag: $t, content: $c}}' <<< "$bases")
      say "$site: incremental build on ${live} (content changed since ${old_content}: ${content})"
    else
      say "$site: full build (content changed since ${old_content}: ${content})"
    fi
    selected+=("$site")
    continue
  fi
  say "$site: skip (live ${live} is current)"
done

sites=$(jq -cn '$ARGS.positional' --args ${selected[@]+"${selected[@]}"})
urls=""
hosts='[]'
for site in ${selected[@]+"${selected[@]}"}; do
  url=$(jq -r --arg s "$site" '.[$s].siteUrl' "$profiles")
  host=${url#*://}
  urls="${urls:+$urls }$url"
  hosts=$(jq -c --arg h "$host" '. + [$h] + (if ($h | split(".") | length) == 2 then ["www." + $h] else [] end)' <<< "$hosts")
done
out=${GITHUB_OUTPUT:-/dev/stdout}
{
  echo "sites=$sites"
  echo "bases=$bases"
  echo "urls=$urls"
  echo "hosts=$hosts"
} >> "$out"
