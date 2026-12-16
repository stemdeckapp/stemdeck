#!/usr/bin/env bash
#
# Tests for scripts/ci/e2e-covered.sh.
#
# The script decides whether ci.yml skips its own Playwright run on a pull
# request into main. A wrong "covered" is silent: the suite does not run on
# what is about to merge. So every case that is not exactly "release of this
# repository, merge identical to the head" must say not covered. Each case
# runs against a throwaway git repository, never this one, and nothing here
# touches the network.
#
# Run:  bash tests/ci/test_e2e_covered_sh.sh

set -uo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="${REPO_ROOT}/scripts/ci/e2e-covered.sh"
REPO="stemdeckapp/stemdeck"

PASS=0
FAIL=0

ok()   { PASS=$((PASS + 1)); printf 'PASS  %s\n' "$1"; }
bad()  { FAIL=$((FAIL + 1)); printf 'FAIL  %s%s\n' "$1" "${2:+  -- $2}"; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# A repository shaped like the real case: main takes squash merges, so the
# head of release and the merge of release into main are different commits.
G=(git -C "$WORK/repo" -c core.autocrlf=false -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false)
git init -q "$WORK/repo"
printf 'a\n' > "$WORK/repo/a.txt"
"${G[@]}" add a.txt
"${G[@]}" commit -q -m base
BASE="$("${G[@]}" rev-parse HEAD)"
printf 'b\n' > "$WORK/repo/b.txt"
"${G[@]}" add b.txt
"${G[@]}" commit -q -m "work on release"
HEAD_SHA="$("${G[@]}" rev-parse HEAD)"
TREE="$("${G[@]}" rev-parse "HEAD^{tree}")"
# The merge commit GitHub builds: two parents, here the same tree as the head.
SAME="$("${G[@]}" commit-tree "$TREE" -p "$BASE" -p "$HEAD_SHA" -m "Merge into main")"
# A merge whose main side holds a hotfix release lacks: a different tree.
printf 'hotfix\n' > "$WORK/repo/c.txt"
"${G[@]}" add c.txt
OTHER_TREE="$("${G[@]}" write-tree)"
OTHER="$("${G[@]}" commit-tree "$OTHER_TREE" -p "$BASE" -p "$HEAD_SHA" -m "Merge into main, with a hotfix")"
MISSING="0123456789abcdef0123456789abcdef01234567"

# expect <name> <covered> <reason pattern> <head ref> <head repo> <base repo> <head sha> <merge sha>
expect() {
  local out code written
  : > "$WORK/output"
  out="$(cd "$WORK/repo" && env HEAD_REF="$4" HEAD_REPO="$5" BASE_REPO="$6" HEAD_SHA="$7" MERGE_SHA="$8" \
    GITHUB_OUTPUT="$WORK/output" bash "$SCRIPT" 2>&1)"
  code=$?
  written="$(cat "$WORK/output")"
  if [ "$code" -eq 0 ] && [ "$written" = "covered=$2" ] && grep -Eq -- "$3" <<< "$out"; then
    ok "$1"
  else
    bad "$1" "exit $code, output '$written': $out"
  fi
}

# The one covered case.
expect "release, merge identical to head, is covered"  true  "identical to release head"  release "$REPO" "$REPO" "$HEAD_SHA" "$SAME"

# The merge differs: main has something release lacks.
expect "release, merge differs, runs here"             false "differs from release head"  release "$REPO" "$REPO" "$HEAD_SHA" "$OTHER"

# Other sources: no push run of e2e-full.yml tests them.
expect "hotfix branch runs here"                       false "not release"                hotfix/crash "$REPO" "$REPO" "$HEAD_SHA" "$SAME"
expect "unraid branch runs here"                       false "not release"                unraid/0.22.5 "$REPO" "$REPO" "$HEAD_SHA" "$SAME"
expect "next-release runs here"                        false "not release"                next-release "$REPO" "$REPO" "$HEAD_SHA" "$SAME"
expect "release-x lookalike runs here"                 false "not release"                release-x "$REPO" "$REPO" "$HEAD_SHA" "$SAME"
expect "fork named release runs here"                  false "is in someone/stemdeck"     release someone/stemdeck "$REPO" "$HEAD_SHA" "$SAME"

# Commits that are not there: run here, do not guess.
expect "missing head commit runs here"                 false "head commit .* is not in"   release "$REPO" "$REPO" "$MISSING" "$SAME"
expect "missing merge commit runs here"                false "merge commit .* is not in"  release "$REPO" "$REPO" "$HEAD_SHA" "$MISSING"

# Missing input runs here.
expect "empty HEAD_REF runs here"                      false "an input is empty"          "" "$REPO" "$REPO" "$HEAD_SHA" "$SAME"
expect "empty HEAD_REPO runs here"                     false "an input is empty"          release "" "$REPO" "$HEAD_SHA" "$SAME"
expect "empty BASE_REPO runs here"                     false "an input is empty"          release "$REPO" "" "$HEAD_SHA" "$SAME"
expect "empty HEAD_SHA runs here"                      false "an input is empty"          release "$REPO" "$REPO" "" "$SAME"
expect "empty MERGE_SHA runs here"                     false "an input is empty"          release "$REPO" "$REPO" "$HEAD_SHA" ""

# Outside a git repository: not covered, and still exit 0.
out="$(cd "$WORK" && env HEAD_REF=release HEAD_REPO="$REPO" BASE_REPO="$REPO" HEAD_SHA="$HEAD_SHA" MERGE_SHA="$SAME" \
  GITHUB_OUTPUT= bash "$SCRIPT" 2>&1)"
code=$?
if [ "$code" -eq 0 ] && grep -q "e2e-covered: false" <<< "$out"; then
  ok "outside a git repository says not covered"
else
  bad "outside a git repository says not covered" "exit $code: $out"
fi

printf '\n%d/%d checks passed\n' "$PASS" "$((PASS + FAIL))"
[ "$FAIL" -eq 0 ]
