{ pkgs }:
let
  # Both publishing jobs run on x86_64-linux. Use the static archive from
  # ngit's v3.3.0 installer manifest so publication needs no Rust toolchain.
  ngitArchive = pkgs.fetchurl {
    urls = map (server: "https://${server}/9d55e462ba757667dc8390cc1d3e26842be0a05a2235b964100c0a3b75667fd5")
      [ "relay.ngit.dev" "blossom.primal.net" ];
    hash = "sha256-nVXkYrp1dmfcg5DMHT4mhCvgoFoiNblkEAwKO3Vmf9U=";
  };
  publisher = pkgs.runCommand "ngit-3.3.0" {} ''
    tar xf ${ngitArchive}
    install -Dm755 "$(find . -type f -name ngit)" "$out/bin/ngit"
    "$out/bin/ngit" --version
  '';
  command = name: runtimeInputs: text: pkgs.writeShellApplication {
    inherit name runtimeInputs text;
  };
  workspace = name: tools: text: let script = command name
    (with pkgs; [ nodejs_24 git coreutils gnused gnutar gzip bash ] ++ tools) ''
      git submodule update --init --recursive
      tools=$(mktemp -d)
      export PATH="$tools/bin:$PATH"
      npm install --prefix "$tools" --global --no-audit --no-fund pnpm@10
      ${text}
    ''; in if pkgs.stdenv.isLinux then pkgs.buildFHSEnv {
      inherit name;
      targetPkgs = p: [ p.stdenv.cc.cc.lib p.openssl p.zlib ];
      runScript = "${script}/bin/${name}";
    } else script;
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
  pack = ''bash ${./pack.sh}'';
  # Only these runner inputs enter its source hash. Product dependencies and
  # test sources are supplied by the pnpm workspace at the trigger commit.
  denoDeps = pkgs.mkDenoDeps {
    pname = "marmot-deno-vitest";
    version = "3.2.6";
    src = pkgs.lib.fileset.toSource {
      root = ./deno;
      fileset = pkgs.lib.fileset.unions [
        ./deno/deno.json
        ./deno/deno.lock
        ./deno/vitest.ts
      ];
    };
    entrypoint = "vitest.ts";
    hash = "sha256-ZbFoxzOlLM1qS9zw1GjpR4C0lJfNw6fPL/RUAdZk22Y=";
  };
in {
  node-20 = nodeTests "20";
  node-22 = nodeTests "22";
  node-24 = nodeTests "24";
  bun-latest = bunTests "latest";
  bun-1-1 = bunTests "1.1";
  deno-2 = workspace "deno-tests" [pkgs.deno] ''
    deno --version
    ${install}
    # Manual resolution also honors the pnpm links in the checkout under test.
    deno run -A --cached-only --no-config --node-modules-dir=manual \
      ${denoDeps}/node_modules/.bin/vitest run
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
    bash ${./publish.sh}
  '';
}
