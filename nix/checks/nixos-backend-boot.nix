{ inputs, pkgs }:

let
  testPkgs = pkgs.extend inputs.self.overlays.default;
  common = import ./common.nix {
    inherit inputs;
    pkgs = testPkgs;
  };
in
testPkgs.testers.runNixOSTest {
  name = "xotero-backend-boot";

  nodes.machine = {
    imports = [
      inputs.self.nixosModules.xotero
      common.awsClient
      (common.seedServiceIdentity { })
    ];

    services.xotero = {
      enable = true;
      bind = "127.0.0.1:8189";
      publicUrl = "http://localhost:8189";
      inherit (common) loginKdfKeyFile;
      s3 = {
        inherit (common.s3) endpoint accessKeyFile secretKeyFile;
        region = "us-east-1";
        bucket = "zotero";
      };
    };
    services.rustfs = common.rustfs { };
    environment.systemPackages = [ testPkgs.curl ];
  };

  testScript = ''
    machine.start()
    machine.wait_for_unit("multi-user.target")
    machine.wait_for_unit("xotero.service")
    machine.wait_until_succeeds("aws s3 ls")
    machine.succeed("aws s3 mb s3://zotero")
    machine.wait_until_succeeds(
        "test $(curl -fsS -o /dev/null -w '%{http_code}' "
        "http://127.0.0.1:8189/health/ready) = 204"
    )
  '';
}
