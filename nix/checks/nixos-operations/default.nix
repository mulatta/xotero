{ inputs, pkgs }:

let
  inherit (inputs) self;
  testPkgs = pkgs.extend self.overlays.default;
  common = import ../common.nix {
    inherit inputs;
    pkgs = testPkgs;
  };
in
testPkgs.testers.runNixOSTest {
  name = "xotero-operations";

  nodes.machine = {
    imports = [
      self.nixosModules.xotero
      common.awsClient
    ];

    services.xotero = {
      enable = true;
      bind = "127.0.0.1:8189";
      publicUrl = "http://localhost:8189";
      s3 = {
        inherit (common.s3) endpoint accessKeyFile secretKeyFile;
        region = "us-east-1";
      };
    };

    services.rustfs = common.rustfs { };

    systemd.services.xotero.wantedBy = testPkgs.lib.mkForce [ ];
    systemd.services.xotero.serviceConfig.ExecStopPost = toString (
      testPkgs.writeShellScript "report-xotero-exit" ''
        printf '%s\n' "$SERVICE_RESULT" "$EXIT_CODE" "$EXIT_STATUS"
      ''
    );

    environment.systemPackages = [
      testPkgs.curl
      testPkgs.jq
      testPkgs.postgresql
      testPkgs.xotero
    ];
  };

  testScript = ''
    README = ${builtins.toJSON (import ../readme.nix { inherit (testPkgs) lib; }).commands}
  ''
  + builtins.readFile ./test.py;
}
