{
  description = "xotero";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

    rustfs = {
      url = "github:rustfs/rustfs";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    treefmt-nix = {
      url = "github:numtide/treefmt-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    {
      self,
      nixpkgs,
      treefmt-nix,
      ...
    }@inputs:
    let
      inherit (nixpkgs) lib;

      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];

      eachSystem =
        f:
        lib.genAttrs systems (
          system:
          f {
            inherit system;
            pkgs = nixpkgs.legacyPackages.${system};
          }
        );

      treefmtEval = eachSystem (
        { pkgs, ... }:
        treefmt-nix.lib.evalModule pkgs {
          projectRootFile = "flake.nix";
          programs = {
            deadnix.enable = true;
            keep-sorted.enable = true;
            nixfmt.enable = true;
            rustfmt = {
              enable = true;
              edition = "2021";
            };
            statix.enable = true;
          };
        }
      );

      formatter = lib.mapAttrs (_: evaluation: evaluation.config.build.wrapper) treefmtEval;
    in
    {
      inherit formatter;

      overlays.default = import ./nix/packages;

      nixosModules.web-library = ./nix/modules/nixos/web-library.nix;
      nixosModules.xotero = ./nix/modules/nixos/xotero.nix;
      nixosModules.default = ./nix/modules/nixos/xotero.nix;

      packages = eachSystem ({ pkgs, ... }: lib.fix (final: self.overlays.default final pkgs));

      checks = eachSystem (
        { system, pkgs, ... }:
        let
          checks = import ./nix/checks {
            inherit inputs pkgs;
            inherit (self.packages.${system}) xotero;
            formatting = treefmtEval.${system}.config.build.check self;
          };
        in
        checks
        // lib.optionalAttrs (system == "x86_64-linux") {
          note-title-latency-baseline = checks.integration.perf;
        }
      );

      devShells = eachSystem (
        { system, pkgs }: {
          default = import ./devshell.nix {
            inherit pkgs;
            inherit (self.packages.${system}) zotero-schema;
            formatter = formatter.${system};
          };
        }
      );
    };
}
