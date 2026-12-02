{
  buildNpmPackage,
  fetchFromGitHub,
  lib,
  nodejs_22,
}:

buildNpmPackage {
  pname = "zotero-stream-server";
  version = "0.1.0-unstable";

  src = fetchFromGitHub {
    owner = "zotero";
    repo = "stream-server";
    rev = "fdf7e9f0e38ba3b33a6a8e81f6ec0554c4d47ffe";
    hash = "sha256-qif0y+4lqntEXqmZjv1Z0Km9Gfe8FBJzoH5U1lKTgVY=";
  };

  nodejs = nodejs_22;
  npmDepsHash = "sha256-sIasdXvj+vZidDDaVdb+sdhE58dW2p36MUoyIs7/lMY=";
  makeCacheWritable = true;
  dontNpmBuild = true;

  patches = [
    ./fixture-session.patch
    ./live-session.patch
  ];

  postInstall = ''
    app="$out/lib/node_modules/zotero-stream-server"
    mkdir -p "$out/bin"
    makeWrapper ${lib.getExe nodejs_22} "$out/bin/zotero-stream-server" \
      --add-flags "$app/index.js" \
      --set NODE_CONFIG_DIR "$app/config"
  '';

  meta = {
    description = "Pinned Zotero streaming server for the Web Library VM fixture";
    homepage = "https://github.com/zotero/stream-server";
    license = lib.licenses.agpl3Plus;
    mainProgram = "zotero-stream-server";
  };
}
