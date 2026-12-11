{ pkgs, publisher }:
let
  command = name: runtimeInputs: text: pkgs.writeShellApplication {
    inherit name runtimeInputs text;
  };
  workspace = name: tools: text: command name
    (with pkgs; [ nodejs_24 git coreutils gnused gnutar gzip bash ] ++ tools) ''
      git submodule update --init --recursive
      tools=$(mktemp -d)
      export PATH="$tools/bin:$PATH"
      npm install --prefix "$tools" --global --no-audit --no-fund pnpm@10
      ${text}
    '';
  install = "pnpm install --frozen-lockfile";
  nodeTests = version: workspace "node-${version}" [] ''
    npm install --prefix "$tools" --global --no-audit --no-fund node@${version}
    node --version
    ${install}
    pnpm typecheck:tests
    pnpm vitest run
  '';
  bun = version: ''npm install --prefix "$tools" --global --no-audit --no-fund bun@${version}'';
  bunTests = version: workspace "bun-tests" [] ''
    ${bun version}
    bun --version
    ${install}
    bun run vitest run
  '';
  pack = ''bash .grasp/nix/workflows/pack.sh'';
in {
  node-20 = nodeTests "20";
  node-22 = nodeTests "22";
  node-24 = nodeTests "24";
  bun-latest = bunTests "latest";
  bun-1-1 = bunTests "1.1";
  deno-2 = workspace "deno-tests" [pkgs.deno] ''
    deno --version
    ${install}
    deno run -A --node-modules-dir=auto npm:vitest@3.2.6 run
  '';
  packages-and-demos = workspace "build" [] ''
    ${bun "latest"}
    ${install}
    ${pack}
    pnpm --dir demos build
    cp -R dist "$NGIT_CI_OUTPUT_DIR/"
  '';
  build-docs = workspace "build-docs" [] ''
    ${install}
    pnpm docs:build --base /
    cp -R .vitepress/dist "$NGIT_CI_OUTPUT_DIR/site"
  '';
  deploy = command "deploy" [publisher] ''
    ngit --nbunksec-file "$NGIT_CI_SECRETS_DIR/NOSTR_NBUNKSEC" \
      nsite publish "$NGIT_CI_INPUTS/build/artifacts/docs/site" --json
  '';
  binaries = workspace "binaries" [] ''
    ${bun "1.4.5"}
    ${install}
    tag=""
    suffix="-dev+''${NGIT_CI_COMMIT_SHA:0:7}"
    release=no
    if [[ ''${NGIT_CI_REF_TYPE:-} == tag ]]; then
      tag=$NGIT_CI_REF_NAME
      suffix=""
      release=yes
    fi
    plan=$(node scripts/app-release.mjs --tag "$tag")
    apps=$(sed -n 's/^apps=//p' <<< "$plan")
    pnpm build:cli
    dir="$NGIT_CI_OUTPUT_DIR/bin"
    bun run scripts/compile-binaries.ts --apps "$apps" --version-suffix "$suffix" --outdir "$dir"
    bun run scripts/smoke-binaries.ts --version-suffix "$suffix" --dir "$dir"
    printf %s "$release" > "$NGIT_CI_OUTPUT_DIR/release.txt"
  '';
  release-packages = workspace "release-packages" [] ''
    ${bun "1.4.5"}
    ${install}
    ${pack} "$NGIT_CI_OUTPUT_DIR/packed"
  '';
  publish = command "publish" (with pkgs; [ publisher bash nodejs_24 coreutils gnused ]) ''
    bash .grasp/nix/workflows/publish.sh
  '';
}
