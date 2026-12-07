{ inputs, pkgs }:

inputs.rustfs.packages.${pkgs.stdenv.hostPlatform.system}.rustfs
