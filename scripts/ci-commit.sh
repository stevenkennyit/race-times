#!/usr/bin/env bash
# scripts/ci-commit.sh "<message>" — used by the GitHub Actions workflows:
# commit any changes under data/, docs/ and archive/ and push to the current branch,
# retrying if someone else pushed in the meantime.
set -euo pipefail

git add data docs
[ -d archive ] && git add archive
if git diff --cached --quiet; then
  echo "No changes to commit."
  exit 0
fi
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git commit -q -m "$1"
git --no-pager show --stat --format='%s' HEAD | tail -n 5

branch="${GITHUB_REF_NAME:-main}"
for i in 1 2 3; do
  if git pull --rebase -q origin "$branch" && git push -q origin "HEAD:$branch"; then
    echo "Pushed to $branch."
    exit 0
  fi
  sleep $((i * 10))
done
echo "Push failed after 3 tries." >&2
exit 1
