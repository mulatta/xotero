{ lib, test }:

test.extend {
  modules = [
    {
      name = lib.mkForce "xotero-web-library-upload-timing";
      skipLint = true;
      nodes.machine.environment.etc."xotero-test/upload_timing.py".source = ./upload_timing.py;
      testScript = lib.mkForce (
        builtins.head (lib.splitString "\nwith subtest(" (builtins.readFile ./test.py))
        + ''

          with subtest("Upload timing in the browser"):
              machine.succeed(
                  "cd /etc/xotero-test && python -m upload_timing https://api.example.test 21 6 11"
              )
              machine.copy_from_machine("/tmp/web-library-upload-timing.json")
        ''
      );
    }
  ];
}
