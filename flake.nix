{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";
    deno2nix.url = "github:hzrd149/deno2nix";
    deno2nix.inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs = { nixpkgs, deno2nix, ... }: {
    ngit-ci.commands = nixpkgs.lib.genAttrs [
      "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin"
    ] (system: import ./.grasp/nix/workflows {
      pkgs = import nixpkgs {
        inherit system;
        overlays = [ deno2nix.overlays.default ];
      };
    });
  };
}
