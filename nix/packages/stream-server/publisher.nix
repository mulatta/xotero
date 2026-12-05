{ python3, writeScriptBin }:

let
  python = python3.withPackages (ps: [
    ps.psycopg
    ps.redis
  ]);
in
writeScriptBin "xotero-stream-publisher" ''
  #!${python.interpreter}
  ${builtins.readFile ./publisher.py}
''
