{ pkgs }:
let
  python = pkgs.python3.withPackages (p: [
    p.mypy
    p.pydantic
    p.pytest
    p.typer
  ]);
in
pkgs.runCommand "xotero-api-contracts"
  {
    nativeBuildInputs = [ python ];
    src = pkgs.lib.fileset.toSource {
      root = ../..;
      fileset = pkgs.lib.fileset.unions [
        ../../contracts
        ./nixos-admin/web_admin.py
        ./nixos-exports/default.nix
        ./nixos-key-auth/test.py
        ./nixos-sync/test.py
        ./nixos-web-library/test.py
      ];
    };
  }
  ''
    cp -r "$src" source
    chmod -R u+w source
    cd source
    export PYTHONDONTWRITEBYTECODE=1
    python contracts/validate.py
    mypy contracts/models.py contracts/wire.py contracts/fixtures.py contracts/validate.py
    pytest -p no:cacheprovider contracts/test_validator.py contracts/test_wire.py -q
    mkdir -p "$out"
    cp contracts/data/*.json "$out/"
  ''
