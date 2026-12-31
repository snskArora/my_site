#!/usr/bin/env bash
# Prepares an incremental build (D92): the published site in <out>/html and the content paths that changed since in <out>/changed.txt.
# Usage: fetch-base.sh <image> <published content commit> <content checkout> <out>
set -euo pipefail
image=$1 old=$2 content=$3 out=$4

rm -rf "$out"
mkdir -p "$out/html"

git -C "$content" cat-file -e "${old}^{commit}" 2> /dev/null || git -C "$content" fetch -q --no-tags --depth=1 origin "$old"
git -C "$content" -c core.quotePath=false diff --no-renames --name-only "$old" HEAD > "$out/changed.txt"
git -C "$content" show "$old:manifest.json" > "$out/manifest.json"
jq -rn --slurpfile a "$out/manifest.json" --slurpfile b "$content/manifest.json" \
  '($a[0].files) as $a | ($b[0].files) as $b | ($a + $b | keys[]) | select($a[.] != $b[.])' >> "$out/changed.txt"

docker pull -q "$image"
container=$(docker create "$image")
trap 'docker rm "$container" > /dev/null' EXIT
docker cp "$container:/usr/share/nginx/html/." "$out/html"
