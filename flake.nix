{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";
    ngit.url = "git+https://gitnostr.com/npub15qydau2hjma6ngxkl2cyar74wzyjshvl65za5k5rl69264ar2exs5cyejr/ngit.git?ref=refs/tags/v3.3.0";
  };

  outputs = { nixpkgs, ngit, ... }: {
    ngit-ci.commands = nixpkgs.lib.genAttrs [
      "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin"
    ] (system: import ./.grasp/nix/workflows {
      pkgs = import nixpkgs { inherit system; };
      publisher = ngit.packages.${system}.default;
    });
  };
}
