{ pkgs }:

let
  advisories = pkgs.fetchFromGitHub {
    name = "npm-advisories";
    owner = "github";
    repo = "advisory-database";
    rev = "c0fde03e10a0a8cb197cf45a82916b37e11e908e";
    hash = "sha256-7KQ4MkUvj/a6PhO9ufllh65ZOgtFH2RxnmbwmQJfrx0=";
    postFetch = ''
      mkdir "$TMPDIR/npm"
      grep -rlZ --include='*.json' '"ecosystem": "npm"' "$out/advisories/github-reviewed" \
        | xargs -0 mv -t "$TMPDIR/npm"
      rm -rf "$out"
      mv "$TMPDIR/npm" "$out"
    '';
  };
  licenses = [
    "0BSD"
    "Apache-2.0"
    "BSD-2-Clause"
    "BSD-3-Clause"
    "CC0-1.0"
    "ISC"
    "MIT"
  ];
in
pkgs.runCommand "xotero-client-dependencies"
  {
    nativeBuildInputs = [
      pkgs.jq
      pkgs.osv-scanner
      pkgs.zip
    ];
    licenses = builtins.toJSON licenses;
  }
  ''
    # osv-scanner 2 reads a local database only from this path.
    export OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY=$TMPDIR
    mkdir -p "$TMPDIR/osv-scalibr/npm"
    (cd ${advisories} && zip -q -r "$TMPDIR/osv-scalibr/npm/all.zip" .)

    advisories() {
      osv-scanner scan source --offline -L "package-lock.json:$1"
    }
    # osv-scanner skips a package without an address and reports nothing.
    addresses() {
      jq -r '
        .packages | to_entries[]
        | select(.key != "")
        | select(.value.resolved // "" | startswith("https://registry.npmjs.org/") | not)
        | "\(.key): not from the npm registry"
      ' "$1" > refused.txt
      cat refused.txt
      test ! -s refused.txt
    }
    licenses() {
      jq -r --argjson accepted "$licenses" '
        .packages | to_entries[]
        | select(.value.license as $license | $accepted | index($license) | not)
        | "\(.key): \(.value.license)"
      ' "$1" > refused.txt
      cat refused.txt
      test ! -s refused.txt
    }

    addresses ${../../../client/package-lock.json}
    advisories ${../../../client/package-lock.json}
    licenses ${../../../client/package-lock.json}

    if advisories ${./refused/package-lock.json} > advisories.log 2>&1; then
      cat advisories.log
      exit 1
    fi
    grep -F 'GHSA-xvch-5gv4-984h' advisories.log
    if addresses ${./refused/package-lock.json} > addresses.log; then
      cat addresses.log
      exit 1
    fi
    grep -xF 'node_modules/@example/unlicensed: not from the npm registry' addresses.log
    if licenses ${./refused/package-lock.json} > licenses.log; then
      cat licenses.log
      exit 1
    fi
    grep -xF ': GPL-3.0-only' licenses.log
    grep -xF 'node_modules/@example/unlicensed: null' licenses.log
    touch "$out"
  ''
