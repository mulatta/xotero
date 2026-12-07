{
  lib,
  stdenvNoCC,
  fetchFromGitHub,
  jq,
}:

let
  inherit ((lib.importJSON ../../../checks/contracts/data/web-api.json).sources) WEB;
in

stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "zotero-schema";
  version = "0-unstable-web-library-${finalAttrs.passthru.webLibraryVersion}";

  src = fetchFromGitHub {
    owner = "zotero";
    repo = "zotero-schema";
    rev = WEB.gitlinks."modules/zotero-schema";
    hash = "sha256-sdFeoorYP8oSP2NRhMijL7gOFgW7RCnSQo+tMHIcNvc=";
  };

  nativeBuildInputs = [ jq ];

  installPhase = ''
    runHook preInstall
    jq -e '.version | numbers' schema.json > /dev/null
    install -Dm444 schema.json $out/schema.json
    runHook postInstall
  '';

  passthru.webLibraryVersion = WEB.version;

  meta = {
    description = "Zotero data schema pinned to the commit Web Library ${finalAttrs.passthru.webLibraryVersion} vendors";
    homepage = "https://github.com/zotero/zotero-schema";
    platforms = lib.platforms.all;
  };
})
