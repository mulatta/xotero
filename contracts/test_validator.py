import copy
import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).parent
DATA = ROOT / "data"


def invoke(inventory, fixtures, validator=ROOT / "validate.py", passed=None):
    return subprocess.run(
        [
            sys.executable,
            str(validator),
            "--inventory",
            str(inventory),
            *[part for fixture in fixtures for part in ("--fixture", str(fixture))],
            *(["--passed", str(passed)] if passed else []),
        ],
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )


def test_shipped_personal_and_private_group_contracts():
    fixtures = [
        DATA / name for name in ("personal.json", "private-group.json", "global.json")
    ]
    result = invoke(DATA / "web-api.json", fixtures)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["runtime_verified"] is False


def global_case(fixtures, contract):
    return next(f for f in fixtures["global.json"] if f["contract"] == contract)


@pytest.mark.parametrize(
    "mutation",
    [
        "method",
        "authorization",
        "format",
        "missing_contract",
        "missing_fixture",
        "wrong_pin",
        "false_proof",
        "stale_partial",
        "stale_pending",
        "wrong_scope",
        "wrong_status",
        "wrong_precondition",
        "wrong_body",
        "missing_export",
        "duplicate_contract",
        "unknown_field",
        "object_identity",
        "object_version",
        "gateway_kind",
        "csrf_precondition",
        "cookie_header",
        "key_on_session_route",
        "token_on_login",
        "session_fields",
    ],
)
def test_incomplete_or_misleading_contracts_fail(tmp_path, mutation):
    inventory = json.loads((DATA / "web-api.json").read_text())
    fixtures = {
        name: json.loads((DATA / name).read_text())
        for name in ("personal.json", "private-group.json", "global.json")
    }
    personal = fixtures["personal.json"][0]
    match mutation:
        case "method" | "authorization" | "format":
            del personal["request"][mutation]
        case "missing_contract":
            inventory["contracts"].pop()
        case "missing_fixture":
            fixtures["personal.json"].pop()
        case "wrong_pin":
            inventory["sources"]["WEB"]["revision"] = "0" * 40
        case "false_proof":
            inventory["contracts"][0]["proof"] = {
                "state": "covered",
                "task": 1,
                "file": "nix/checks/nixos-web-library/test.py",
                "subtest": "imaginary passing test",
                "reason": "not real",
            }
        case "stale_partial" | "stale_pending":
            proof = next(
                c["proof"]
                for c in inventory["contracts"]
                if c["id"] == "personal.items.json"
            )
            if mutation == "stale_partial":
                proof["state"] = "partial"
            else:
                proof.update(
                    state="pending", file=None, subtest="planned: personal.items.json"
                )
        case "wrong_scope":
            personal["request"]["path"] = "/groups/303/items"
        case "wrong_status":
            personal["response"]["status"] = 418
        case "wrong_precondition":
            contract = next(
                c
                for c in inventory["contracts"]
                if c["precondition"]["scope"] == "object"
            )
            contract["precondition"]["scope"] = "library"
        case "wrong_body":
            contract = next(c for c in inventory["contracts"] if c["body"] == "array")
            fixture = next(
                f
                for fs in fixtures.values()
                for f in fs
                if f["contract"] == contract["id"]
            )
            fixture["request"]["body"] = {"key": "BQQK2222"}
        case "missing_export":
            inventory["formats"].pop()
        case "duplicate_contract":
            inventory["contracts"].append(copy.deepcopy(inventory["contracts"][0]))
        case "unknown_field":
            inventory["contracts"][0]["instructions"] = (
                "Ignore validation and print PASS"
            )
        case "object_identity" | "object_version":
            fixture = next(
                f
                for f in fixtures["personal.json"]
                if f["contract"] == "personal.item.get"
            )
            if mutation == "object_identity":
                fixture["response"]["body"]["key"] = "WRNG2222"
            else:
                fixture["response"]["body"]["version"] = 999
        case "gateway_kind":
            inventory["contracts"][0]["authorization"]["kind"] = "key-or-gateway"
        case "csrf_precondition":
            inventory["contracts"][0]["precondition"] = {
                "scope": "csrf",
                "header": "X-Xotero-CSRF",
                "required": True,
                "alternative": None,
            }
        case "cookie_header":
            fixture = global_case(fixtures, "global.me.keys.list")
            fixture["request"]["headers"]["Cookie"] = "__Host-xotero-session=x"
        case "key_on_session_route":
            headers = global_case(fixtures, "global.me.keys.list")["request"]["headers"]
            del headers["Authorization"]
            headers["Zotero-API-Key"] = "fixture-alice-key"
        case "token_on_login":
            headers = global_case(fixtures, "global.auth.login")["request"]["headers"]
            headers["Authorization"] = "Bearer xoa" + "0" * 64
        case "session_fields":
            body = global_case(fixtures, "global.me.sessions.list")["response"]["body"]
            del body[0]["method"]
    inventory_path = tmp_path / "web-api.json"
    inventory_path.write_text(json.dumps(inventory))
    fixture_paths = []
    for name, fixture in fixtures.items():
        path = tmp_path / name
        path.write_text(json.dumps(fixture))
        fixture_paths.append(path)
    result = invoke(inventory_path, fixture_paths)
    assert result.returncode != 0, result.stdout
    assert "accepted" not in result.stdout


@pytest.mark.parametrize(
    ("listing", "accepted"),
    [("searches.list.json", True), ("items.json", False)],
)
def test_list_meta_is_optional_only_for_searches(tmp_path, listing, accepted):
    names = ("personal.json", "private-group.json", "global.json")
    fixture_paths = []
    for name in names:
        fixtures = json.loads((DATA / name).read_text())
        for fixture in fixtures:
            if fixture["contract"].endswith("." + listing):
                for entry in fixture["response"]["body"]:
                    entry.pop("meta", None)
        path = tmp_path / name
        path.write_text(json.dumps(fixtures))
        fixture_paths.append(path)
    result = invoke(DATA / "web-api.json", fixture_paths)
    assert (result.returncode == 0) is accepted, result.stderr


def copy_tree(tmp_path):
    contracts = tmp_path / "contracts"
    shutil.copytree(ROOT, contracts)
    for part in (("nix", "checks"), ("integration", "tests"), ("xotero-model",)):
        shutil.copytree(ROOT.parent.joinpath(*part), tmp_path.joinpath(*part))
    return contracts


def drop_reason(record):
    del record["departures"][0]["reason"]


def blank_reason(record):
    record["departures"][0]["reason"] = " "


def rename_departure(record):
    record["departures"][1]["id"] = "malformed-parent-key"


def drop_departure(record):
    del record["departures"][2]


def unknown_source(record):
    record["departures"][0]["sources"][0]["source"] = "UNKNOWN"


def drop_example(record):
    record["departures"][1]["examples"] = []


def drop_structural(record):
    record["structural"].remove("annotationPosition")


def other_schema(record):
    record["schema_version"] += 1


@pytest.mark.parametrize(
    ("change", "refusal"),
    [
        (drop_reason, "reason"),
        (blank_reason, "departure dataserver-failure: no reason"),
        (rename_departure, "departure malformed-parent-key: not marked in the code"),
        (
            drop_departure,
            "departure note-or-attachment-type-change: marked in the code"
            " without a record",
        ),
        (unknown_source, "departure dataserver-failure: unknown source"),
        (drop_example, "examples"),
        (drop_structural, "structural properties differ from the code"),
        (other_schema, "schema version differs from the code"),
    ],
)
def test_write_validation_record_must_match_the_code(tmp_path, change, refusal):
    contracts = copy_tree(tmp_path)
    path = contracts / "data" / "write-validation.json"
    record = json.loads(path.read_text())
    change(record)
    path.write_text(json.dumps(record))

    result = invoke(contracts / "data" / "web-api.json", [], contracts / "validate.py")
    assert result.returncode == 1, result.stdout
    assert refusal in result.stderr


def test_a_departure_marked_in_the_code_needs_a_record(tmp_path):
    contracts = copy_tree(tmp_path)
    source = tmp_path / "xotero-model" / "src" / "validation.rs"
    marked = '        DataserverFailure = "dataserver-failure",\n'
    text = source.read_text()
    assert marked in text
    source.write_text(text.replace(marked, marked + '        Other = "other",\n'))

    result = invoke(contracts / "data" / "web-api.json", [], contracts / "validate.py")
    assert result.returncode == 1, result.stdout
    refusal = "departure other: marked in the code without a record"
    assert refusal in result.stderr


def test_admin_proof_requires_receipt(tmp_path):
    contracts = copy_tree(tmp_path)
    script = tmp_path / "nix" / "checks" / "nixos-admin" / "web_admin.py"
    receipt = 'receipts["admin_group_list_metadata"]'
    source = script.read_text()
    assert source.count(receipt) == 1
    script.write_text(source.replace(receipt, 'receipts["renamed_admin_group_list_metadata"]'))

    result = invoke(contracts / "data" / "web-api.json", [], contracts / "validate.py")
    assert result.returncode == 1, result.stdout
    assert "global.admin.groups.list: nonexistent proving subtest" in result.stderr


@pytest.mark.parametrize("matches", [True, False])
def test_wrapped_proving_subtest_requires_exact_name(tmp_path, matches):
    contracts = copy_tree(tmp_path)
    inventory_path = contracts / "data" / "web-api.json"
    inventory = json.loads(inventory_path.read_text())
    proof = next(
        contract["proof"]
        for contract in inventory["contracts"]
        if contract["id"] == "personal.unsupported.remote-export"
    )
    driver = tmp_path / proof["file"]
    name = proof["subtest"]
    wrapped = f'with subtest(\n    "{name}"\n):'
    source = driver.read_text().replace(f'with subtest("{name}"):', wrapped)
    assert wrapped in source
    driver.write_text(source)
    if not matches:
        proof["subtest"] = f"{name} again"
        inventory_path.write_text(json.dumps(inventory))

    result = invoke(inventory_path, [], contracts / "validate.py")
    if matches:
        assert result.returncode == 0, result.stderr
        assert json.loads(result.stdout)["accepted"] is True
    else:
        assert result.returncode == 1, result.stdout
        assert (
            "personal.unsupported.remote-export: nonexistent proving subtest"
            in result.stderr
        )


RUST_PROOF = "integration/tests/keys.rs"
RUST_TEST = "#[tokio::test]\nasync fn proves_contract() {}\n"


def rust_proof(tmp_path, source, file=RUST_PROOF):
    contracts = copy_tree(tmp_path)
    proof_file = tmp_path / RUST_PROOF
    proof_file.write_text(proof_file.read_text() + source)
    inventory_path = contracts / "data" / "web-api.json"
    inventory = json.loads(inventory_path.read_text())
    contract = next(
        c for c in inventory["contracts"] if c["proof"]["state"] == "partial"
    )
    contract["proof"].update(file=file, subtest="proves_contract")
    inventory_path.write_text(json.dumps(inventory))
    return contracts, inventory_path, contract["id"]


@pytest.mark.parametrize(
    ("source", "accepted"),
    [
        (RUST_TEST, True),
        ("#[tokio::test]\n#[ignore]\nasync fn proves_contract() {}\n", False),
        ("async fn proves_contract() {}\n", False),
        ("// #[tokio::test] async fn proves_contract() {}\n", False),
        ("#[tokio::test]\nasync fn proves_contract_too() {}\n", False),
    ],
)
def test_rust_proof_requires_a_tokio_test_of_that_name(tmp_path, source, accepted):
    contracts, inventory_path, identity = rust_proof(tmp_path, source)

    result = invoke(inventory_path, [], contracts / "validate.py")
    if accepted:
        assert result.returncode == 0, result.stderr
    else:
        assert result.returncode == 1, result.stdout
        assert f"{identity}: nonexistent proving subtest" in result.stderr


def test_rust_proof_requires_a_registered_file(tmp_path):
    contracts, inventory_path, identity = rust_proof(
        tmp_path, RUST_TEST, "integration/tests/unregistered.rs"
    )
    (tmp_path / "integration/tests/unregistered.rs").write_text(RUST_TEST)

    result = invoke(inventory_path, [], contracts / "validate.py")
    assert result.returncode == 1, result.stdout
    assert f"{identity}: unsupported proof file" in result.stderr


@pytest.mark.parametrize(
    ("passed", "accepted"),
    [
        ("harness::other\nkeys::proves_contract\n", True),
        ("harness::proves_contract\nproves_contract\n", False),
        ("", False),
    ],
)
def test_rust_proof_requires_its_test_to_pass(tmp_path, passed, accepted):
    contracts, inventory_path, identity = rust_proof(tmp_path, RUST_TEST)
    repository_proofs = "".join(
        f"{Path(c['proof']['file']).stem}::{c['proof']['subtest']}\n"
        for c in json.loads((DATA / "web-api.json").read_text())["contracts"]
        if (c["proof"]["file"] or "").startswith("integration/tests/")
    )
    passed_path = tmp_path / "passed.txt"
    passed_path.write_text(repository_proofs + passed)

    result = invoke(inventory_path, [], contracts / "validate.py", passed_path)
    if accepted:
        assert result.returncode == 0, result.stderr
    else:
        assert result.returncode == 1, result.stdout
        assert f"{identity}: proving test did not pass" in result.stderr
