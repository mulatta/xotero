{ pkgs, xotero }:

pkgs.runCommand "xotero-account-page"
  {
    nativeBuildInputs = [
      pkgs.openssl
      pkgs.postgresql
      pkgs.socat
      xotero
      (pkgs.python3.withPackages (ps: [ ps.playwright ]))
    ];
    PLAYWRIGHT_BROWSERS_PATH = pkgs.playwright-driver.browsers.override {
      withChromium = false;
      withWebkit = false;
      withFfmpeg = false;
    };
    FONTCONFIG_FILE = pkgs.makeFontsConf { fontDirectories = [ pkgs.dejavu_fonts ]; };
  }
  ''
    export HOME=$TMPDIR
    mkdir -p "$out"
    python3 -u ${./journey.py} "$out" 2>&1 | tee "$out/journey.log"
  ''
