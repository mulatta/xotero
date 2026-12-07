final: prev: {
  translation-server = prev.callPackage ./translation-server { };
  web-library = prev.callPackage ./web-library { inherit (final) zotero-schema; };
  xotero = prev.callPackage ./xotero { inherit (final) zotero-schema; };
  zotero-schema = prev.callPackage ./zotero-schema { };
}
