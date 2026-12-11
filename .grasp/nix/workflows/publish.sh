#!/usr/bin/env bash
set -euo pipefail

[[ $NGIT_CI_REF_TYPE == tag ]]
tag=$NGIT_CI_REF_NAME
work=$(mktemp -d)
plan=$(node scripts/app-release.mjs --tag "$tag" --notes "$work/notes.md")
kind=$(sed -n 's/^kind=//p' <<< "$plan")
case "$kind" in
  core) app=marmot-ts; version=${tag#v} ;;
  cli|tui) app=marmots-$kind; version=${tag#"$app-v"} ;;
  *) exit 1 ;;
esac

# CI uploads the tested tarballs directly, independently of npm approval.
printf 'schema: 1\napplication: %s\n' "$app" > "$work/manifest.yaml"
assets=()
packed="$NGIT_CI_INPUTS/packages/artifacts/tarballs/packed"
for file in "$packed"/*.tgz; do
  if [[ $kind == core || ${file##*/} == "internet-privacy-$app-$version.tgz" ]]; then
    assets+=(--platform-agnostic-file "$file")
  fi
done
[[ ${#assets[@]} -gt 0 ]]

for target in linux-x64 linux-arm64 darwin-x64 darwin-arm64; do
  case "$target" in
    linux-x64) platform=linux-x86_64 ;;
    linux-arm64) platform=linux-aarch64 ;;
    darwin-x64) platform=darwin-x86_64 ;;
    darwin-arm64) platform=darwin-arm64 ;;
  esac
  for file in "$NGIT_CI_INPUTS/$target/artifacts/binaries/bin/"*; do
    assets+=(--file "$platform=$file")
    (cd "$(dirname "$file")" && sha256sum "$(basename "$file")") >> "$work/SHA256SUMS"
  done
done

ngit=(ngit --nbunksec-file "$NGIT_CI_SECRETS_DIR/NOSTR_NBUNKSEC")
edit=()
if "${ngit[@]}" release view "$app@$version" --json >/dev/null; then
  edit=(--edit)
fi
"${ngit[@]}" release publish "$version" --commit "$NGIT_CI_COMMIT_SHA" --add-application-platforms \
  --manifest "$work/manifest.yaml" --notes-file "$work/notes.md" \
  "${assets[@]}" --platform-agnostic-file "$work/SHA256SUMS" "${edit[@]}" --json
