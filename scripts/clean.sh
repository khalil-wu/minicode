#!/usr/bin/env bash
# Run from any directory. Only consider bytecode next to tracked Python sources.
set -euo pipefail

usage() { echo '用法  bash scripts/clean.sh [--dry-run | --apply]'; }
apply=false
if (( $# > 1 )); then usage >&2; exit 2; fi
case "${1:-}" in
    ''|--dry-run) ;;
    --apply) apply=true ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
esac

cd -P -- "$(dirname -- "$0")/.."
if [[ ! -e .git || ! -f scripts/clean.sh || ! . -ef "$(git rev-parse --show-toplevel)" ]]; then
    echo '无法确认 MiniCode 工作树，已停止清理。' >&2
    exit 1
fi

# Never walk output, user data, virtual environments or dependency trees.
# Recheck the directory chain before deletion in case a checkout was replaced
# by a symlink or a nested worktree.
is_project_directory() {
    local dir=./${1#./}
    while [[ "$dir" != . ]]; do
        [[ -d "$dir" && ! -L "$dir" && ! -e "$dir/.git" && ! -L "$dir/.git" ]] || return 1
        dir=${dir%/*}
    done
}

shopt -s nullglob
candidates() {
    git ls-files -z --cached -- ':(top,glob)*.py' 'backend/*.py' 'scripts/*.py' 'tests/*.py' |
    while IFS= read -r -d '' source; do
        source=./$source
        cache=${source%/*}/__pycache__
        [[ -d "$cache" && -f "$source" && ! -L "$source" ]] || continue
        is_project_directory "$cache" || continue
        module=${source##*/}
        module=${module%.py}
        for file in "$cache/$module".*py[co]; do
            [[ -f "$file" && ! -L "$file" ]] || continue
            suffix=${file#"$cache/$module"}
            [[ "$suffix" =~ ^(\.cpython-[0-9]+t?(-pytest-[0-9.]+|\.opt-[0-9]+)?)?\.py[co]$ ]] || continue
            printf '%s\0' "$file"
        done
    done
}

# check-ignore excludes tracked files even if a matching ignore rule exists.
# Exit 1 means there were no ignored paths, including on a second run.
if ! $apply; then
    echo '仅预览。确认没有任务在使用这些缓存后，可加 --apply 清理。'
fi
candidates | { git check-ignore --stdin -z || [[ $? == 1 ]]; } |
while IFS= read -r -d '' file; do
    cache=${file%/*}
    is_project_directory "$cache" || continue
    [[ -f "$file" && ! -L "$file" ]] || continue
    printf '%q\n' "$file"
    if $apply; then
        rm -- "$file"
        # A recovery file or any other unselected entry keeps the directory.
        rmdir -- "$cache" 2>/dev/null || true
    fi
done
