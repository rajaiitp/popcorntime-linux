#!/usr/bin/env bash
# Release title and notes for a tag, used by the Release job in build.yml.
#
#   title = first line of the annotated tag message (the tag name if none)
#   notes = the rest of the tag message, then .github/release-notes-footer.md
#
# Write the notes when tagging, e.g.:
#   git tag -a v0.5.2-pre.3 -F notes.md     (first line of notes.md = title)
#
# Usage: release-notes.sh <tag> <notes-file>   (prints the title)
# Needs gh with GH_TOKEN; reads the tag through the API because
# actions/checkout drops the annotation of the checked-out tag.

set -euo pipefail

tag=$1
out=$2
repo=${GITHUB_REPOSITORY:-rajaiitp/popcorntime-linux}
here=$(cd "$(dirname "$0")/.." && pwd)

msg=""
ref=$(gh api "repos/$repo/git/ref/tags/$tag" --jq '.object.type + " " + .object.sha')
if [ "${ref%% *}" = "tag" ]; then
  # annotated tag: drop a trailing PGP/SSH signature block if the tag is signed
  msg=$(gh api "repos/$repo/git/tags/${ref#* }" --jq .message |
    sed '/^-----BEGIN \(PGP\|SSH\) SIGNATURE-----/,$d')
fi

title=$(printf '%s\n' "$msg" | sed -n '1p')
[ -n "$title" ] || title=$tag

# everything after the first line, without leading blank lines
body=$(printf '%s\n' "$msg" | sed '1d' | sed '/./,$!d')

{
  if [ -n "$body" ]; then
    printf '%s\n\n' "$body"
  fi
  cat "$here/release-notes-footer.md"
} > "$out"

printf '%s\n' "$title"
