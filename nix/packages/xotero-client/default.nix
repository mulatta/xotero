{
  lib,
  stdenv,
  buildNpmPackage,
  importNpmLock,
  emptyFile,
}:

let
  root = ../../../client;
  inherit (stdenv.hostPlatform.node) platform arch;
  runsHere =
    module: lib.elem platform (module.os or [ platform ]) && lib.elem arch (module.cpu or [ arch ]);
  files = lib.fileset.unions [
    (root + "/.npmrc")
    (root + "/headers.json")
    (root + "/index.html")
    (root + "/package.json")
    (root + "/package-lock.json")
    (root + "/tsconfig.json")
    (root + "/vite.config.ts")
    (lib.fileset.fileFilter (file: !(lib.hasInfix ".test." file.name || file.hasExt "grit")) (
      root + "/src"
    ))
  ];
in
buildNpmPackage {
  pname = "xotero-client";
  version = "0.1.0";

  src = lib.fileset.toSource {
    inherit root;
    fileset = files;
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

  installPhase = ''
    runHook preInstall
    cp -r dist "$out"
    runHook postInstall
  '';

  passthru = {
    inherit files;
    headers = lib.importJSON (root + "/headers.json");
  };

  meta = {
    description = "Client of the xotero reference manager";
    license = lib.licenses.mit;
    maintainers = [ lib.maintainers.mulatta ];
  };
}
