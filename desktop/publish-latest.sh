#!/usr/bin/env bash
# Mirrors a tagged release's official installers into the rolling `desktop-latest` release under versionless names,
# so the landing page can link to stable URLs. Usage: publish-latest.sh <desktop-vX.Y.Z[-linux|-macos]> <dir> <repo>
set -euo pipefail
tag=$1 dir=$2 repo=$3
version=${tag#desktop-v}; version=${version%-linux}; version=${version%-macos}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "not a release tag: $tag" >&2; exit 1; }
out=$(mktemp -d); trap 'rm -rf "$out"' EXIT

shopt -s nullglob
for f in "$dir"/orbits-official-"$version"-*; do
  name=${f##*/}; rest=${name#orbits-official-"$version"-}
  case "$name" in
    *.AppImage|*.deb) platform=linux ;;
    *.dmg|*.zip) platform=macos ;;
    *.exe) platform=windows ;;
    *) continue ;;
  esac
  mkdir -p "$out/$platform"
  cp -- "$f" "$out/$platform/orbits-official-$platform-$rest"
done
[[ -n $(ls "$out") ]] || { echo "no official installers for $version in $dir" >&2; exit 1; }

gh release view desktop-latest --repo "$repo" >/dev/null 2>&1 \
  || gh release create desktop-latest --repo "$repo" --prerelease --latest=false --target "${GITHUB_SHA:-main}" \
       --title 'Orbits Desktop · latest' \
       --notes 'Rolling copies of the newest official desktop installers. Versioned releases keep the full history.' \
  || gh release view desktop-latest --repo "$repo" >/dev/null # the other platform's job may have created it

for d in "$out"/*/; do
  platform=$(basename "$d")
  # never let a re-run of an older tag replace a newer platform build
  current=$(gh release download desktop-latest --repo "$repo" -p "VERSION-$platform" -O - 2>/dev/null || true)
  if [[ -n $current && $(printf '%s\n%s\n' "$current" "$version" | sort -V | tail -1) != "$version" ]]; then
    echo "desktop-latest $platform is already $current; skipping $version"
    continue
  fi
  (cd "$d" && sha256sum -- * > "SHA256SUMS-$platform" && echo "$version" > "VERSION-$platform")
  gh release upload desktop-latest --repo "$repo" --clobber -- "$d"/*
  echo "desktop-latest $platform -> $version"
done
