{ pkgs }:
cutoff:
let
  migrations = ../../xotero/migrations;
  entries = builtins.readDir migrations;
in
pkgs.linkFarm "xotero-${cutoff}-migrations" (
  map
    (name: {
      inherit name;
      path = migrations + "/${name}";
    })
    (
      builtins.filter (
        name:
        entries.${name} == "regular"
        && builtins.match "[0-9]{4}_.+\\.sql" name != null
        && builtins.substring 0 4 name <= cutoff
      ) (builtins.attrNames entries)
    )
)
