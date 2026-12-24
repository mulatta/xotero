{
  lib,
  stdenv,
  buildNpmPackage,
  importNpmLock,
  emptyFile,
  biome,
}:

let
  root = ../../../client;
  inherit (stdenv.hostPlatform.node) platform arch;
  runsHere =
    module: lib.elem platform (module.os or [ platform ]) && lib.elem arch (module.cpu or [ arch ]);
in
buildNpmPackage {
  pname = "xotero-client";
  version = "0.1.0";

  src = lib.fileset.toSource {
    inherit root;
    fileset = lib.fileset.unions [
      (root + "/.npmrc")
      (root + "/biome.json")
      (root + "/headers.json")
      (root + "/index.html")
      (root + "/package.json")
      (root + "/package-lock.json")
      (root + "/src")
      (root + "/test")
      (root + "/tsconfig.json")
      (root + "/vite.config.ts")
    ];
  };

  inherit (importNpmLock) npmConfigHook;
  npmDeps = importNpmLock {
    npmRoot = root;
    # npm skips a package for another platform, so it is not fetched.
    packageSourceOverrides = lib.mapAttrs (_: _: emptyFile) (
      lib.filterAttrs (_: module: !runsHere module)
        (lib.importJSON (root + "/package-lock.json")).packages
    );
  };

  doCheck = true;
  nativeCheckInputs = [ biome ];
  checkPhase = ''
    runHook preCheck
    if [ "$(npm config get ignore-scripts)" != true ]; then
      echo "client/.npmrc lets the scripts of packages run"
      exit 1
    fi
    npm run lint
    npm test
    runHook postCheck
  '';

  installPhase = ''
    runHook preInstall
    cp -r dist "$out"
    runHook postInstall
  '';

  passthru.headers = lib.importJSON (root + "/headers.json");

  meta = {
    description = "Client of the xotero reference manager";
    license = lib.licenses.mit;
    maintainers = [ lib.maintainers.mulatta ];
  };
}
