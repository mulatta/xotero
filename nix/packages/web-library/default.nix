{
  lib,
  buildNpmPackage,
  fetchFromGitHub,
  fetchNpmDeps,
  fetchurl,
  jq,
  nodejs_24,
  rsync,
  zotero-schema,
}:

let
  inherit ((lib.importJSON ../../../contracts/data/web-api.json).sources) WEB;
  src = fetchFromGitHub {
    owner = "zotero";
    repo = "web-library";
    rev = WEB.revision;
    fetchSubmodules = true;
    hash = "sha256-wTaAutNNTQqzVCvlC9YykyuT0oJNOTHxGgJ5JZXC9sQ=";
  };
  moduleDeps =
    path: hash:
    fetchNpmDeps {
      src = "${src}/modules/${path}";
      inherit hash;
    };
  readerDeps = moduleDeps "reader" "sha256-/Szv0BWy9zHLrusRxo8XRtfyFmq/rS4GG1iO7NkV2BQ=";
  pdfjsDeps = moduleDeps "reader/pdfjs/pdf.js" "sha256-xq0RhCruM22mFC3zkHpn4hX8YdO32Sn42fbSC0cQXFw=";
  workerDeps = moduleDeps "pdf-worker" "sha256-dUGZ0RsmW+cAXPi78W9eX7kQnTiCVc8K9lPPtw8Cif0=";
  editorDeps = moduleDeps "note-editor" "sha256-we1pP2tYzAOX+kmsFnLA20s8iuCPX5wbiiqv0K1mjQI=";

  mathRev = "31bb011ed2537b63d3978cb227e60d9debb97e12";
  prosemirrorMath = buildNpmPackage {
    pname = "zotero-prosemirror-math";
    version = "0-unstable";

    src = fetchFromGitHub {
      owner = "zotero";
      repo = "prosemirror-math";
      rev = mathRev;
      hash = "sha256-aSHfY0G3jnC37YV1F63g1ofYxceym91prTfEsIUXSXY=";
    };

    nodejs = nodejs_24;
    npmDepsHash = "sha256-RrqaSsm8l4T5avyMxN0N7kH78wMspvBDF7Lu2f3R7Tg=";
    makeCacheWritable = true;
    npmBuildScript = "build:lib";

    installPhase = ''
      runHook preInstall
      mkdir -p "$out"
      cp -r dist "$out/"
      runHook postInstall
    '';
  };

  readerLocaleRev = "a6a919234a360f5cc0f8dbf45b84e1fafc546f41";
  editorLocaleRev = "b4f1deb998cca0eae6234dafcb9c3b41405a943e";
  zoteroFile =
    rev: path: hash:
    fetchurl {
      url = "https://raw.githubusercontent.com/zotero/zotero/${rev}/${path}";
      inherit hash;
    };
  readerZoteroLocale =
    zoteroFile readerLocaleRev "chrome/locale/en-US/zotero/zotero.ftl"
      "sha256-6KZS1/JGJ+YAxsxVXxoeopjYlcldc1b6x2B4FjYcmJ4=";
  readerLocale =
    zoteroFile readerLocaleRev "chrome/locale/en-US/zotero/reader.ftl"
      "sha256-mf5pgTD2t5T3KgFAVZuQ6AE44AKwbYDd/bnDSgE4HX0=";
  readerBrand =
    zoteroFile readerLocaleRev "app/assets/branding/locale/brand.ftl"
      "sha256-KO7twZTq6vAPSIDQgSo9A/+ZVkeDw37sIqySviTtnIk=";
  editorZoteroLocale =
    zoteroFile editorLocaleRev "chrome/locale/en-US/zotero/zotero.ftl"
      "sha256-Txpzz+SkrT5Vu0Z5nTR4j22dKadLNYBKwHFQzA/DcPk=";
  editorLocale =
    zoteroFile editorLocaleRev "chrome/locale/en-US/zotero/note-editor.ftl"
      "sha256-pKec1mlK4GD5IdBlLDaNTZiBvFPCUXaTAuNy1bRjF8o=";
  citeproc =
    zoteroFile "08880f7a0e51021cc13b6aff248fdcbc96234c91" "chrome/content/zotero/xpcom/citeproc.js"
      "sha256-TnF8snwdZgJLuqV4YEIDwXivBOeJxiRKci30TXBjFGY=";
  styles = fetchurl {
    url = "https://www.zotero.org/styles-files/styles.json";
    hash = "sha256-GJiGmAKwe+x6zhFumpCTyLpGMBNhw5BJNBvgHe06n5k=";
  };
  fontWoff = fetchurl {
    url = "https://www.zotero.org/static/web-library/fonts/36AC02_5_0.woff";
    hash = "sha256-w/W+HiOvQahFdJJE2+ZJ3IKdbXDPygnhREUaCrDUqQI=";
  };
  fontWoff2 = fetchurl {
    url = "https://www.zotero.org/static/web-library/fonts/36AC02_5_0.woff2";
    hash = "sha256-DM7WI1eflHaSAAD1uKhflZFe9NiUgBbS0CyJlW4ck3w=";
  };
in

buildNpmPackage {
  pname = "web-library";
  inherit src;
  patches = [
    ../../patches/web-library-first-stream-update.patch
    ../../patches/web-library-selected-row.patch
    ../../patches/web-library-server-sort.patch
    ../../patches/web-library-reader-deletion.patch
    ../../patches/web-library-group-access.patch
    ../../patches/web-library-parent-items.patch
    ../../patches/web-library-copy-items.patch
    ../../patches/web-library-attachment-url.patch
    ../../patches/web-library-upload-retry.patch
  ];
  inherit (WEB) version;
  nodejs = nodejs_24;
  npmDepsHash = "sha256-vCSajjqch1PmlbXxHadylS46c6ol5gVgyqtm19Tk9qg=";
  makeCacheWritable = true;
  nativeBuildInputs = [
    jq
    rsync
  ];

  postPatch = ''
    (
      cd src/static/icons/12/item-type
      sed 's/attachment-file-/document-/g' attachment-file.svg > document.svg
      sed 's/attachment-link-/link-/g' attachment-link.svg > link.svg
    )

    echo '${WEB.lock_sha256}  package-lock.json' | sha256sum -c -
  '';

  buildPhase = ''
    runHook preBuild

    jq -e --arg version '${WEB.version}' '.version == $version' package.json > /dev/null
    jq -e --arg revision '${mathRev}' \
      '.packages["node_modules/@benrbray/prosemirror-math"].resolved | endswith("#" + $revision)' \
      modules/note-editor/package-lock.json > /dev/null
    cmp modules/zotero-schema/schema.json ${zotero-schema}/schema.json
    substituteInPlace modules/reader/pdfjs/build --replace-fail $'\nnpm ci\n' $'\n'

    export npm_config_offline=true
    export NODE_ENV=production

    installModuleDeps() {
      local module="$1" cache
      cache=$(mktemp -d)
      cp -r "$2/." "$cache"
      chmod -R u+w "$cache"
      (
        cd "$module"
        export npm_config_cache="$cache"
        npm ci --include=dev --ignore-scripts
        patchShebangs --build node_modules
        npm rebuild esbuild unrs-resolver
      )
    }

    installModuleDeps modules/reader ${readerDeps}
    installModuleDeps modules/reader/pdfjs/pdf.js ${pdfjsDeps}
    installModuleDeps modules/pdf-worker ${workerDeps}
    installModuleDeps modules/note-editor ${editorDeps}

    install -Dm444 ${readerZoteroLocale} modules/reader/locales/en-US/zotero.ftl
    install -Dm444 ${readerLocale} modules/reader/locales/en-US/reader.ftl
    install -Dm444 ${readerBrand} modules/reader/locales/en-US/brand.ftl
    echo '${readerLocaleRev}' > modules/reader/locales/.signature
    install -Dm444 ${editorZoteroLocale} modules/note-editor/locales/en-US/zotero.ftl
    install -Dm444 ${editorLocale} modules/note-editor/locales/en-US/note-editor.ftl
    echo '${editorLocaleRev}' > modules/note-editor/locales/.signature

    (cd modules/reader && PDFJS_CONFIG=web bash pdfjs/build && npm exec -- webpack --config-name web)
    (cd modules/pdf-worker && npm run build)
    cp -r ${prosemirrorMath}/dist modules/note-editor/node_modules/@benrbray/prosemirror-math/dist
    (cd modules/note-editor && npm exec -- webpack --node-env production --config-name web)

    cp -r modules/reader/build/web src/static/reader
    cp -r modules/pdf-worker/build src/static/pdf-worker
    cp -r modules/note-editor/build/web src/static/note-editor
    install -Dm444 ${fontWoff} src/static/fonts/36AC02_5_0.woff
    install -Dm444 ${fontWoff2} src/static/fonts/36AC02_5_0.woff2
    install -Dm444 ${styles} data/styles.json
    mkdir -p src/static/js
    node_modules/.bin/terser ${citeproc} --compress --mangle --safari10 -o src/static/js/citeproc.js

    npm run build:version
    npm run build:locale
    STYLES_CACHE_TIME=Infinity npm run build:styles-json
    npm run build:check-icons
    npm run build:all
    npm run build:postprocess

    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p "$out/share/web-library"
    cp -r build/. "$out/share/web-library/"
    install -Dm444 COPYING "$out/share/licenses/web-library/COPYING"
    runHook postInstall
  '';

  meta = {
    description = "Zotero Web Library static assets";
    homepage = "https://github.com/zotero/web-library";
    changelog = "https://github.com/zotero/web-library/releases/tag/v${WEB.version}";
    license = lib.licenses.agpl3Only;
    platforms = lib.platforms.all;
  };
}
