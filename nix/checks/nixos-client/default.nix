{ inputs, pkgs }:

let
  inherit (inputs) self;
  testPkgs = pkgs.extend self.overlays.default;
  inherit (testPkgs) xotero-client;
  common = import ../common.nix {
    inherit inputs;
    pkgs = testPkgs;
  };

  # Each builder makes other keys at this path, so no derivation may hold their bytes. The machine reads them by path.
  certificates =
    testPkgs.runCommand "xotero-test-certificates" { nativeBuildInputs = [ testPkgs.minica ]; }
      ''
        minica --domains api.example.test,library.example.test,other.example.test
        mkdir "$out"
        cp minica.pem api.example.test/{cert,key}.pem "$out"
      '';
  tls = {
    forceSSL = true;
    sslCertificate = "${certificates}/cert.pem";
    sslCertificateKey = "${certificates}/key.pem";
  };
in
testPkgs.testers.runNixOSTest {
  name = "xotero-client";

  nodes.machine = {
    imports = [
      self.nixosModules.xotero
      common.awsClient
    ];

    virtualisation = {
      cores = 4;
      memorySize = 4096;
    };
    system.switch.enable = true;

    networking.hosts."127.0.0.1" = [
      "api.example.test"
      "library.example.test"
      "other.example.test"
    ];

    services.xotero = {
      enable = true;
      publicUrl = "https://api.example.test";
      client = {
        enable = true;
        origin = "https://library.example.test";
      };
      s3 = {
        inherit (common.s3) endpoint accessKeyFile secretKeyFile;
        region = "us-east-1";
      };
    };

    services.rustfs = common.rustfs { } // {
      settings.RUSTFS_CORS_ALLOWED_ORIGINS = "https://library.example.test";
    };

    services.nginx = {
      commonHttpConfig = ''
        add_header X-Other "of every host" always;
        proxy_request_buffering off;
      '';
      virtualHosts = {
        "api.example.test" = tls;
        "library.example.test" = tls;
        "other.example.test" = tls // {
          locations."/".return = "200 other";
        };
      };
    };

    specialisation.next.configuration.services.xotero.client.package = xotero-client.overrideAttrs {
      postPatch = ''
        substituteInPlace src/frame/texts.ts \
          --replace-fail "Sign in to xotero" "Sign in to XOTERO"
      '';
    };

    environment = {
      etc = {
        "xotero-test/served.py".source = ./served.py;
        "xotero-test/journey.py".source = ./journey.py;
      };
      variables = {
        CLIENT_FILES = "${xotero-client}";
        CLIENT_HEADERS = "${../../../client/headers.json}";
        TEST_CA = "${certificates}/minica.pem";
        PLAYWRIGHT_BROWSERS_PATH = "${testPkgs.playwright-driver.browsers.override {
          withChromium = false;
          withWebkit = false;
          withFfmpeg = false;
        }}";
      };
      systemPackages = [
        testPkgs.nssTools
        testPkgs.xotero
        (testPkgs.python3.withPackages (ps: [ ps.playwright ]))
      ];
    };
  };

  testScript = ''
    README = ${builtins.toJSON (import ../readme.nix { inherit (testPkgs) lib; }).commands}
  ''
  + builtins.readFile ./test.py;
}
