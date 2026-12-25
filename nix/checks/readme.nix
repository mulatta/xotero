{ lib }:

let
  oneLine =
    lines: lib.concatStringsSep " " (lib.filter (word: word != "") (lib.splitString " " lines));
  everySecond = list: lib.ifilter0 (index: _: lib.mod index 2 == 1) list;
  outside = list: lib.ifilter0 (index: _: lib.mod index 2 == 0) list;

  parts = lib.splitString "```" (builtins.readFile ../../README.md);
  blocks = map (
    block:
    let
      lines = lib.splitString "\n" block;
    in
    {
      language = lib.head lines;
      text = lib.concatStringsSep "\n" (lib.tail lines);
    }
  ) (everySecond parts);
  typed = lib.concatMap (
    block: map oneLine (lib.splitString "\n" (lib.replaceStrings [ "\\\n" ] [ " " ] block.text))
  ) blocks;
  named = lib.concatMap (
    prose:
    map (span: oneLine (lib.replaceStrings [ "\n" ] [ " " ] span)) (
      everySecond (lib.splitString "`" prose)
    )
  ) (outside parts);

  commands = {
    cors = "curl -sS -o /dev/null -D - -X OPTIONS https://s3.example.test/xotero -H 'Origin: https://library.example.test' -H 'Access-Control-Request-Method: POST'";
    init = "sudo -u xotero env XOTERO_DATABASE_URL='postgres:///xotero?host=/run/postgresql' xotero init --username alice --display-name Alice --password-file /run/secrets/xotero/admin-password";
    start = "sudo systemctl start xotero.service";
    stop = "systemctl stop xotero.service xotero-gc.timer xotero-gc.service";
    dump = "sudo -u xotero pg_dump --format=custom xotero > xotero.dump";
    dropDatabase = "sudo -u postgres dropdb xotero";
    createDatabase = "sudo -u postgres createdb -O xotero xotero";
    restore = "sudo -u xotero pg_restore --exit-on-error --dbname=xotero < xotero.dump";
    mark = "xotero-mark";
    restored = "sudo xotero-restored";
    lateUploads = "--accept-late-uploads";
    passwords = "--passwords keep";
    missingFiles = "--accept-missing-files";
    takeOver = "--take-over-bucket";
    startAgain = "systemctl start xotero.service xotero-gc.timer";
  };
  gone = lib.attrNames (lib.filterAttrs (_: command: !lib.elem command (typed ++ named)) commands);

  modules = lib.filter (
    block: block.language == "nix" && lib.hasInfix "nixosModules.xotero" block.text
  ) blocks;
in
assert lib.assertMsg (gone == [ ])
  "README.md does not have the commands that the VM checks run as ${lib.concatStringsSep ", " gone}. Change the README and nix/checks/readme.nix together.";
assert lib.assertMsg (lib.length modules == 1)
  "README.md has ${toString (lib.length modules)} modules that install xotero, and the check reads one.";
{
  inherit commands;
  module = import (builtins.toFile "readme-install.nix" (lib.head modules).text);
}
