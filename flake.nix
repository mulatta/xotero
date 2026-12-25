{
  description = "xotero";

  inputs = {
    advisory-db = {
      url = "github:rustsec/advisory-db";
      flake = false;
    };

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
            biome = {
              enable = true;
              formatCommand = "format";
              includes = [
                "client/*"
                "nix/demo/*.json"
                "nix/demo/*.ts"
              ];
              excludes = [
                "client/package-lock.json"
                "client/src/api/generated.ts"
              ];
              settings = { inherit (lib.importJSON ./client/biome.json) formatter; };
            };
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

      nixosModules.xotero = ./nix/modules/nixos/xotero.nix;
      nixosModules.default = ./nix/modules/nixos/xotero.nix;

      packages = eachSystem (
        { system, pkgs }:
        let
          packages = lib.fix (final: self.overlays.default final pkgs);
        in
        packages
        // lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          demo = pkgs.callPackage ./nix/demo (
            packages // { inherit (inputs.rustfs.packages.${system}) rustfs; }
          );
        }
      );

      checks = eachSystem (
        { system, pkgs, ... }:
        import ./nix/checks {
          inherit inputs pkgs;
          inherit (self.packages.${system}) translation-server xotero xotero-client;
          formatting = treefmtEval.${system}.config.build.check self;
        }
      );

      devShells = eachSystem (
        { system, pkgs }: {
          default = import ./devshell.nix {
            inherit pkgs;
            formatter = formatter.${system};
          };
        }
      );
    };
}
