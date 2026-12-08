{ inputs, pkgs }:
let
  browserTest = import ./nixos-web-library;
  same = browserTest { inherit inputs pkgs; };
  focused = browserTest {
    inherit inputs pkgs;
    crossOrigin = true;
    fullCoverage = false;
  };
  full = browserTest {
    inherit inputs pkgs;
    crossOrigin = true;
    fullCoverage = true;
  };
in
pkgs.runCommand "xotero-browser-coverage-timing"
  {
    requiredSystemFeatures = [
      "kvm"
      "nixos-test"
    ];
    nativeBuildInputs = [ pkgs.jq ];
  }
  ''
    export LOGFILE=/dev/null
    mkdir -p "$out"
    printf '[]\n' > "$out/times.json"

    measure() {
      local mode="$1" pair="$2" driver="$3" work seconds
      work="$(mktemp -d)"
      printf 'COVERAGE_TIMING start pair=%s mode=%s\n' "$pair" "$mode"
      mkdir -p "$work/run" "$work/result" "$work/tmp"
      (
        cd "$work/run"
        export TMPDIR="$work/tmp"
        "$driver/bin/nixos-test-driver" -o "$work/result"
      ) > "$out/$pair-$mode.log" 2>&1 || {
        tail -80 "$out/$pair-$mode.log"
        exit 1
      }
      seconds="$(sed -n 's/.*test script finished in \([0-9.]*\)s.*/\1/p' "$out/$pair-$mode.log")"
      jq -e --arg mode "$mode" --argjson pair "$pair" --argjson seconds "$seconds" \
        '. + [{mode: $mode, pair: $pair, seconds: $seconds}]' "$out/times.json" > "$work/times.json"
      cp "$work/times.json" "$out/times.json"
      printf 'COVERAGE_TIMING finish pair=%s mode=%s seconds=%s\n' "$pair" "$mode" "$seconds"
    }

    measure full 1 ${full.driver}
    measure focused 1 ${focused.driver}
    measure focused 2 ${focused.driver}
    measure full 2 ${full.driver}
    measure full 3 ${full.driver}
    measure focused 3 ${focused.driver}
    measure same 0 ${same.driver}
    printf 'CROSS_ORIGIN_TIMING '
    jq -c . "$out/times.json"
  ''
