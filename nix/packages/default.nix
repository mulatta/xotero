_final: prev: {
  translation-server = prev.callPackage ./translation-server { };
  xotero = prev.callPackage ./xotero { };
  xotero-client = prev.callPackage ./xotero-client { };
}
