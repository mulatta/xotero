{
  inputs,
  pkgs,
  xotero,
  formatting,
}:

{
  inherit formatting;
  api-contracts = import ./api-contracts.nix { inherit pkgs; };
  clippy = import ./clippy.nix { inherit pkgs xotero; };
}
// pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
  cross-origin-timing = import ./cross-origin-timing.nix { inherit inputs pkgs; };
  nixos-admin = import ./nixos-admin { inherit inputs pkgs; };
  nixos-exports = import ./nixos-exports { inherit inputs pkgs; };
  nixos-key-auth = import ./nixos-key-auth { inherit inputs pkgs; };
  nixos-operations = import ./nixos-operations { inherit inputs pkgs; };
  nixos-sync = import ./nixos-sync { inherit inputs pkgs; };
  nixos-web-library = import ./nixos-web-library { inherit inputs pkgs; };
  nixos-web-library-cross-origin = import ./nixos-web-library {
    inherit inputs pkgs;
    crossOrigin = true;
  };
}
