{
  inputs,
  pkgs,
  xotero,
  formatting,
}:

let
  contractProofs = [
    ../../contracts
    ../../integration/tests
    ./nixos-admin/web_admin.py
    ./nixos-exports/driver.py
    ./nixos-web-library/test.py
  ];
in
{
  inherit formatting;

  backend-only-closure =
    let
      closure = pkgs.closureInfo { rootPaths = [ xotero ]; };
    in
    pkgs.runCommand "xotero-backend-only-closure" { } ''
      if grep -E '^/nix/store/[0-9a-z]{32}-(web-library|chromium|redis|valkey|xotero-stream-relay|stream-relay)(-|$)' \
        ${closure}/store-paths; then
        exit 1
      fi
      cp ${closure}/store-paths "$out"
    '';

  api-contracts =
    pkgs.runCommand "xotero-api-contracts"
      {
        nativeBuildInputs = [
          (pkgs.python3.withPackages (p: [
            p.mypy
            p.pydantic
            p.pytest
            p.typer
          ]))
        ];
        src = pkgs.lib.fileset.toSource {
          root = ../..;
          fileset = pkgs.lib.fileset.unions contractProofs;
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
      '';

  clippy = xotero.overrideAttrs (old: {
    pname = "xotero-clippy";
    nativeBuildInputs = old.nativeBuildInputs ++ [ pkgs.clippy ];
    buildPhase = ''
      runHook preBuild
      cargo clippy --offline --all-targets --all-features -- -D warnings
      runHook postBuild
    '';
    doCheck = false;
    installPhase = "touch $out";
  });
}
// pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
  nixos-install-config =
    assert import ./nixos-operations/install-config.nix { inherit inputs pkgs; };
    pkgs.runCommand "xotero-nixos-install-config" { } "touch $out";
  integration = pkgs.rustPlatform.buildRustPackage (finalAttrs: {
    pname = "xotero-integration";
    version = "0.0.0";
    src = pkgs.lib.fileset.toSource {
      root = ../..;
      fileset = pkgs.lib.fileset.unions (
        contractProofs
        ++ [
          ../../Cargo.lock
          ../../Cargo.toml
          ../../integration
          ../../xotero/Cargo.toml
          ../../xotero/src
        ]
      );
    };
    cargoLock.lockFile = ../../Cargo.lock;
    buildAndTestSubdir = "integration";
    nativeCheckInputs = [
      inputs.rustfs.packages.${pkgs.stdenv.hostPlatform.system}.rustfs
      pkgs.postgresql
      (pkgs.python3.withPackages (p: [
        p.pydantic
        p.typer
      ]))
    ];
    XOTERO_BIN = pkgs.lib.getExe xotero;
    inherit (xotero) XOTERO_SCHEMA;
    checkPhase = ''
      cargoCheckHook 2>&1 | tee test.log
      sed -n 's/^test \(.*\) \.\.\. ok$/\1/p' test.log | LC_ALL=C sort > passed.txt
      python contracts/validate.py --passed passed.txt
    '';
    installPhase = ''
      mkdir -p "$out"
      cp passed.txt "$out/"
    '';
    passthru.perf = finalAttrs.finalPackage.overrideAttrs {
      pname = "xotero-integration-perf";
      checkFlags = [
        "--ignored"
        "--test-threads=1"
        "--nocapture"
        "perf::"
      ];
      checkPhase = ''
        cargoCheckHook 2>&1 | tee test.log
      '';
      installPhase = ''
        mkdir -p "$out"
        cp test.log "$out/"
      '';
    };
  });
  nixos-admin = import ./nixos-admin { inherit inputs pkgs; };
  nixos-backend-boot = import ./nixos-backend-boot.nix { inherit inputs pkgs; };
  nixos-exports = import ./nixos-exports { inherit inputs pkgs; };
  nixos-operations = import ./nixos-operations { inherit inputs pkgs; };
  nixos-web-library = import ./nixos-web-library { inherit inputs pkgs; };
  nixos-web-library-cross-origin = import ./nixos-web-library {
    inherit inputs pkgs;
    crossOrigin = true;
  };
  nixos-web-library-reference = import ./nixos-web-library-reference { inherit inputs pkgs; };
}
// pkgs.lib.optionalAttrs (pkgs.stdenv.hostPlatform.system == "x86_64-linux") {
  demo = inputs.self.nixosConfigurations.demo.config.system.build.toplevel;
}
