#!/usr/bin/env bash
#
# Decides whether a pull request into main may skip ci.yml's own Playwright
# run because e2e-full.yml already runs the whole suite on the same content.
#
# Every push to release runs e2e-full.yml on its commit. A pull request from
# release into main gets a "synchronize" event from that same push, and
# ci.yml then ran the whole suite again: two full runs of one commit, side by
# side (runs 49761304134 and 49762125735, both on 8083346). The pull
# request's own run tests GitHub's merge of release into main, not the
# release commit. main takes squash merges (linear history), so it is never
# an ancestor of release and the two commits always differ; their trees are
# what can be the same. They are the same whenever main holds nothing that
# release lacks, which is the usual case. Then the e2e-full run of the
# release head already tested exactly what this pull request would merge,
# and its checks show on the pull request, since they belong to its head
# commit.
#
# Covered, so the copy is skipped, only when all of these hold:
#   - the source branch is release, in this repository (a fork can name its
#     branch release, and no push of a fork's branch runs e2e-full.yml here);
#   - the merge commit's tree equals the head commit's tree.
# Anything else, a hotfix/* or unraid/* source, a merge that differs (main has
# a hotfix release lacks) or a git error, says not covered, and the whole
# suite runs here as before. A wrong "not covered" costs one duplicate run; a
# wrong "covered" would skip the suite, so every doubt goes that way.
#
# Inputs, from the environment (ci.yml passes them from the event):
#   HEAD_REF    the pull request's source branch
#   HEAD_REPO   owner/name of the repository that branch lives in
#   BASE_REPO   owner/name of this repository
#   HEAD_SHA    the pull request's head commit
#   MERGE_SHA   the merge commit the pull request's run checked out
# Both commits must be in the local repository (ci.yml checks out the merge
# with fetch-depth 2, which brings its two parents).
#
# Prints the reason, and writes covered=true or covered=false to
# $GITHUB_OUTPUT when that is set. Exits 0 either way, so a decision is never
# a failed check; exits 2 only when GITHUB_OUTPUT is set but not writable.

set -uo pipefail

head_ref="${HEAD_REF:-}"
head_repo="${HEAD_REPO:-}"
base_repo="${BASE_REPO:-}"
head_sha="${HEAD_SHA:-}"
merge_sha="${MERGE_SHA:-}"

decide() {
  printf 'e2e-covered: %s: %s\n' "$1" "$2"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf 'covered=%s\n' "$1" >> "$GITHUB_OUTPUT" || exit 2
  fi
  exit 0
}

[ -n "$head_ref" ] && [ -n "$head_repo" ] && [ -n "$base_repo" ] \
  && [ -n "$head_sha" ] && [ -n "$merge_sha" ] \
  || decide false "an input is empty, so the whole suite runs here"

[ "$head_repo" = "$base_repo" ] \
  || decide false "the source branch is in $head_repo, not $base_repo"

[ "$head_ref" = "release" ] \
  || decide false "the source is $head_ref, not release; no push run of e2e-full.yml covers it"

head_tree="$(git rev-parse --verify --quiet "${head_sha}^{tree}")" \
  || decide false "head commit $head_sha is not in this checkout"
merge_tree="$(git rev-parse --verify --quiet "${merge_sha}^{tree}")" \
  || decide false "merge commit $merge_sha is not in this checkout"

[ "$head_tree" = "$merge_tree" ] \
  || decide false "the merge into main differs from release head $head_sha (main has changes release lacks), so it is tested here"

decide true "the merge into main is identical to release head $head_sha, which e2e-full.yml runs the whole suite on (push to release)"
