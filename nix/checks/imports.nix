{ lib }:

let
  inherit (builtins) filter isList isString;
  # Node erases `import type` and never opens the file that it names.
  withoutTypes = text: lib.concatStrings (filter isString (builtins.split "import type [^;]*;" text));
  namedIn =
    file:
    map lib.head (
      filter isList (builtins.split "\"([^\" ]+\\.tsx?)\"" (withoutTypes (builtins.readFile file)))
    );
  item = file: {
    key = toString file;
    inherit file;
  };
in
files:
map ({ file, ... }: file) (
  builtins.genericClosure {
    startSet = map item files;
    operator =
      { file, ... }:
      map item (filter builtins.pathExists (map (name: dirOf file + "/${name}") (namedIn file)));
  }
)
