{
  lib,
  makeWrapper,
  postgresql,
  python3,
  runCommand,
  rustfs,
  xotero,
}:

runCommand "xotero-synthetic-library"
  {
    nativeBuildInputs = [ makeWrapper ];
    meta.mainProgram = "synthetic-library";
  }
  ''
    makeWrapper ${python3.interpreter} "$out/bin/synthetic-library" \
      --add-flags "-I ${./synthetic_library.py}" \
      --prefix PATH : ${
        lib.makeBinPath [
          postgresql
          rustfs
          xotero
        ]
      }
    "$out/bin/synthetic-library" shapes > /dev/null
  ''
