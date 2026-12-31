{
  inputs,
  pkgs,
  translation-server,
  xotero,
  xotero-client,
  formatting,
}:

let
  inherit (pkgs) lib;
in
{
  inherit formatting;

  backend-only-closure =
    let
      closure = pkgs.closureInfo { rootPaths = [ xotero ]; };
    in
    pkgs.runCommand "xotero-backend-only-closure" { } ''
      if grep -E '^/nix/store/[0-9a-z]{32}-(chromium|redis|valkey|xotero-stream-relay|stream-relay)(-|$)' \
        ${closure}/store-paths; then
        exit 1
      fi
      cp ${closure}/store-paths "$out"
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

  client = xotero-client.overrideAttrs (old: {
    pname = "xotero-client-tests";
    packaged = xotero-client;
    src = lib.fileset.toSource {
      root = ../../client;
      fileset = lib.fileset.unions [
        xotero-client.files
        ../../client/biome.json
        ../../client/src
        ../../client/test
      ];
    };
    nativeBuildInputs = old.nativeBuildInputs ++ [ pkgs.biome ];
    buildPhase = ''
      runHook preBuild
      if [ "$(npm config get ignore-scripts)" != true ]; then
        echo "client/.npmrc lets the scripts of packages run"
        exit 1
      fi
      npx tsc
      npx tsc -p src/sw
      npm run lint
      npm test
      runHook postBuild
    '';
    installPhase = "touch $out";
  });

  client-trial = xotero-client.overrideAttrs (old: {
    pname = "xotero-client-trial";
    src = lib.fileset.toSource {
      root = ../../client;
      fileset = lib.fileset.unions (
        [
          xotero-client.files
          ../../client/biome.json
          ../../client/src/core/pure.grit
          ../../client/trial
        ]
        ++ import ./imports.nix { inherit lib; } (lib.filesystem.listFilesRecursive ../../client/trial)
      );
    };
    nativeBuildInputs = old.nativeBuildInputs ++ [ pkgs.biome ];
    buildPhase = ''
      runHook preBuild
      npx tsc -p trial
      npm run lint
      npx vitest run trial
      runHook postBuild
    '';
    installPhase = "touch $out";
  });

  client-dependencies = import ./client-dependencies { inherit pkgs; };

  rust-dependencies = import ./rust-dependencies { inherit inputs pkgs xotero; };

  links =
    let
      root = ../..;
      documents = lib.fileset.toSource {
        inherit root;
        fileset = lib.fileset.unions [
          ../../AGENTS.md
          ../../README.md
          (lib.fileset.fileFilter (file: file.hasExt "md") ../../docs)
        ];
      };
      names = map (lib.path.removePrefix root) (lib.filesystem.listFilesRecursive root);
    in
    pkgs.runCommand "xotero-links"
      {
        nativeBuildInputs = [ pkgs.python3 ];
        names = lib.concatLines names;
        passAsFile = [ "names" ];
      }
      ''
        cp -r ${documents} tree
        chmod -R u+w tree
        cd tree
        while read -r name; do
          mkdir -p "$(dirname "$name")"
          touch "$name"
        done < "$namesPath"
        python3 ${./links.py} . README.md AGENTS.md docs
        touch "$out"
      '';
}
// import ./quint.nix { inherit pkgs; }
// lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
  account-page = import ./account-page { inherit pkgs xotero; };
  nixos-install-config =
    assert import ./nixos-operations/install-config.nix { inherit inputs pkgs; };
    pkgs.runCommand "xotero-nixos-install-config" { } "touch $out";
  integration = pkgs.rustPlatform.buildRustPackage {
    pname = "xotero-integration";
    version = "0.0.0";
    src = lib.fileset.toSource {
      root = ../..;
      fileset = lib.fileset.unions [
        ../../Cargo.lock
        ../../Cargo.toml
        ../../client/src/core/copy.test.ts
        ../../client/src/core/held.test.ts
        ../../client/src/core/log.test.ts
        ../../client/src/core/read.test.ts
        ../../client/src/core/sync.test.ts
        ../../client/src/core/view.test.ts
        ../../client/test/server.test.ts
        ../../docs/API.md
        ../../docs/adr/1005-accounts-and-devices.md
        ../../integration
        ../../spec/sync.qnt
        ../../spec/sync_test.qnt
        ../../spec/uploads.qnt
        ../../spec/uploads_test.qnt
        ../../xotero/Cargo.toml
        ../../xotero/migrations
        ../../xotero/src
      ];
    };
    cargoLock.lockFile = ../../Cargo.lock;
    buildAndTestSubdir = "integration";
    nativeCheckInputs = [
      inputs.rustfs.packages.${pkgs.stdenv.hostPlatform.system}.rustfs
      pkgs.postgresql
    ];
    XOTERO_BIN = lib.getExe xotero;
    XOTERO_TICKET_TRACES =
      pkgs.runCommand "xotero-ticket-traces"
        {
          nativeBuildInputs = [
            pkgs.jq
            pkgs.quint
          ];
        }
        ''
          export HOME=$TMPDIR
          mkdir -p "$out" traces
          quint run ${../../spec/tickets.qnt} --main=ticketsServer --init=start --step=play \
            --invariants exactlyOnce noLie accepted --seed=1 \
            --max-samples=100 --n-traces=100 --max-steps=25 --out-itf="traces/{seq}.itf.json"
          # quint writes the time of the run into #meta.
          for trace in traces/*; do
            jq --compact-output 'del(."#meta")' "$trace" > "$out/''${trace#traces/}"
          done
        '';
    checkFlags = [ "--include-ignored" ];
    checkPhase = ''
      cargoCheckHook 2>&1 | tee test.log
      if grep '^test .* \.\.\. ignored' test.log; then
        exit 1
      fi
      sed -n 's/^test \(.*\) \.\.\. ok$/\1/p' test.log | LC_ALL=C sort > passed.txt
    '';
    installPhase = ''
      mkdir -p "$out"
      cp passed.txt "$out/"
    '';
  };
  nixos-admin = import ./nixos-admin { inherit inputs pkgs; };
  nixos-backend-boot = import ./nixos-backend-boot.nix { inherit inputs pkgs; };
  nixos-client = import ./nixos-client { inherit inputs pkgs; };
  nixos-operations = import ./nixos-operations { inherit inputs pkgs; };
  nixos-translation = import ./nixos-translation { inherit inputs pkgs; };
}
// lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux (
  let
    trials = import ./client-trials.nix {
      inherit
        inputs
        pkgs
        translation-server
        xotero
        xotero-client
        ;
    };
  in
  trials
  // {
    demo = import ./demo.nix {
      inherit lib pkgs xotero-client;
      inherit (inputs.self.packages.${pkgs.stdenv.hostPlatform.system}) demo;
      trial = trials.client-faults-chromium;
    };
  }
)
