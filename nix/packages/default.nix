_final: prev: {
  translation-server = prev.callPackage ./translation-server { };
  xotero = prev.callPackage ./xotero { };
}
