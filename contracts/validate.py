# /// script
# requires-python = ">=3.12"
# dependencies = ["pydantic>=2,<3", "typer>=0.12,<1"]
# ///

import json
import re
from pathlib import Path
from typing import Annotated

import typer
from fixtures import ContractError, require, validate_fixture
from models import Fixture, Inventory, WriteValidation
from pydantic import TypeAdapter, ValidationError

ROOT = Path(__file__).parent
DATA = ROOT / "data"
SUBTEST_HEADER = r'with subtest\(\s*"{}"\s*\):'
RUST_TEST = r"(?m)^\s*#\[tokio::test\]\s*async fn {}\("
RUST_TESTS = "integration/tests/"
DEPARTURES = ("xotero-model/src/validation.rs", "Departure")
STRUCTURAL = ("xotero-model/src/property.rs", "Structural")
SCHEMA_SNAPSHOT = "xotero-model/schema.snapshot"
PROOF_UNITS = {
    "integration/tests/account.rs": RUST_TEST,
    "integration/tests/authorize.rs": RUST_TEST,
    "integration/tests/file_contracts.rs": RUST_TEST,
    "integration/tests/files.rs": RUST_TEST,
    "integration/tests/fulltext.rs": RUST_TEST,
    "integration/tests/groups.rs": RUST_TEST,
    "integration/tests/harness.rs": RUST_TEST,
    "integration/tests/history.rs": RUST_TEST,
    "integration/tests/invitations.rs": RUST_TEST,
    "integration/tests/items.rs": RUST_TEST,
    "integration/tests/keys.rs": RUST_TEST,
    "integration/tests/login.rs": RUST_TEST,
    "integration/tests/metadata.rs": RUST_TEST,
    "integration/tests/pending_cleanup.rs": RUST_TEST,
    "integration/tests/queries.rs": RUST_TEST,
    "integration/tests/registration.rs": RUST_TEST,
    "integration/tests/selection.rs": RUST_TEST,
    "integration/tests/sessions.rs": RUST_TEST,
    "integration/tests/settings.rs": RUST_TEST,
    "integration/tests/sql_counts.rs": RUST_TEST,
    "integration/tests/storage.rs": RUST_TEST,
    "integration/tests/uploads.rs": RUST_TEST,
    "integration/tests/version_faults.rs": RUST_TEST,
    "integration/tests/writes.rs": RUST_TEST,
    "nix/checks/nixos-exports/driver.py": SUBTEST_HEADER,
    "nix/checks/nixos-web-library/test.py": SUBTEST_HEADER,
    "nix/checks/nixos-admin/web_admin.py": r'receipts\[\s*"{}"\s*\] *=(?!=)',
}
app = typer.Typer()


def named(path: str, enum: str) -> list[str]:
    source = (ROOT.parent / path).read_text()
    block = re.search(rf"\benum {enum} \{{(.*?)\}}", source, re.S)
    if block is None:
        raise ContractError(f"{path}: enum {enum} not found")
    return re.findall(r'=\s*"([^"]+)"', block.group(1))


def validate_write_validation(record: WriteValidation, sources: set[str]) -> None:
    snapshot = (ROOT.parent / SCHEMA_SNAPSHOT).read_text().splitlines()
    require(
        f"version {record.schema_version}" in snapshot,
        "write validation: schema version differs from the code",
    )
    require(
        record.structural == named(*STRUCTURAL),
        "write validation: structural properties differ from the code",
    )
    recorded = [departure.id for departure in record.departures]
    require(
        len(set(recorded)) == len(recorded), "write validation: duplicate departure"
    )
    marked = named(*DEPARTURES)
    for identity in recorded:
        require(identity in marked, f"departure {identity}: not marked in the code")
    for name in marked:
        require(
            name in recorded, f"departure {name}: marked in the code without a record"
        )
    for departure in record.departures:
        require(departure.reason.strip() != "", f"departure {departure.id}: no reason")
        for citation in departure.sources:
            require(
                citation.source in sources, f"departure {departure.id}: unknown source"
            )
            require(
                ".." not in Path(citation.path).parts,
                f"departure {departure.id}: unsafe source path",
            )


def validate(
    inventory: Inventory,
    fixtures: list[Fixture],
    write_validation: WriteValidation,
    passed: set[str] | None = None,
) -> None:
    floor = json.loads((DATA / "coverage.json").read_text())
    require(inventory.base == floor["base"], "base revision drift")
    require(
        {key: value.model_dump() for key, value in inventory.sources.items()}
        == floor["sources"],
        "pinned source/lock/gitlink drift",
    )
    require(
        {f.key: (f.mime, f.translator, f.extension) for f in inventory.formats}
        == {
            f["key"]: (f["mime"], f["translator"], f["extension"])
            for f in floor["formats"]
        }
        and len(inventory.formats) == len(floor["formats"]),
        "export allowlist incomplete or altered",
    )
    contracts = {contract.id: contract for contract in inventory.contracts}
    require(len(contracts) == len(inventory.contracts), "duplicate contract")
    require(
        set(contracts) == set(floor["contracts"]),
        "selected contract coverage incomplete",
    )
    require(
        {d.id for d in inventory.discrepancies} == set(floor["discrepancies"]),
        "source discrepancies incomplete",
    )
    require(inventory.assets == floor["assets"], "asset consumer mapping incomplete")
    require(
        inventory.requirements == floor["requirements"],
        "fixed application requirements incomplete",
    )
    cases = {fixture.contract: fixture for fixture in fixtures}
    require(len(cases) == len(fixtures), "duplicate fixture")
    require(set(cases) == set(contracts), "fixture coverage incomplete")
    for identity, contract in contracts.items():
        expected = floor["contracts"][identity]
        for field in (
            "origin",
            "method",
            "path",
            "scope",
            "query",
            "body",
            "envelope",
            "precondition",
            "authorization",
            "status",
            "headers",
            "format",
            "sources",
        ):
            require(
                contract.model_dump()[field] == expected[field],
                f"{identity}: selected {field} contract changed",
            )
        for citation in contract.sources:
            require(citation.source in inventory.sources, f"{identity}: unknown source")
            require(
                ".." not in Path(citation.path).parts, f"{identity}: unsafe source path"
            )
        proof = contract.proof
        if proof.state in {"covered", "partial"}:
            if proof.file not in PROOF_UNITS:
                raise ContractError(f"{identity}: unsupported proof file")
            source = (ROOT.parent / proof.file).read_text()
            unit = PROOF_UNITS[proof.file].format(re.escape(proof.subtest))
            require(
                re.search(unit, source) is not None,
                f"{identity}: nonexistent proving subtest",
            )
            if passed is not None and proof.file.startswith(RUST_TESTS):
                require(
                    f"{Path(proof.file).stem}::{proof.subtest}" in passed,
                    f"{identity}: proving test did not pass",
                )
        covered_subtest = proof.subtest if proof.state == "covered" else None
        require(
            expected["covered_subtest"] == covered_subtest,
            f"{identity}: unsubstantiated implementation claim",
        )
        require(
            proof.state != "pending" or proof.task > 1,
            f"{identity}: pending task missing",
        )
        validate_fixture(contract, cases[identity])
    validate_write_validation(write_validation, set(inventory.sources))


@app.command()
def main(
    inventory: Annotated[Path, typer.Option()] = DATA / "web-api.json",
    fixture: Annotated[list[Path] | None, typer.Option()] = None,
    passed: Annotated[Path | None, typer.Option()] = None,
    write_validation: Annotated[Path, typer.Option()] = DATA / "write-validation.json",
) -> None:
    """Accept a complete inventory and all fixtures, or exit nonzero."""
    paths = (
        fixture
        if fixture is not None
        else [
            inventory.parent / name
            for name in ("personal.json", "private-group.json", "global.json")
        ]
    )
    try:
        target = Inventory.model_validate_json(inventory.read_text())
        adapter = TypeAdapter(list[Fixture])
        cases = [
            case for path in paths for case in adapter.validate_json(path.read_text())
        ]
        validate(
            target,
            cases,
            WriteValidation.model_validate_json(write_validation.read_text()),
            set(passed.read_text().split()) if passed else None,
        )
    except (OSError, ValidationError, ContractError, json.JSONDecodeError) as error:
        typer.echo(f"invalid contracts: {error}", err=True)
        raise typer.Exit(1) from error
    typer.echo(
        json.dumps(
            {
                "accepted": True,
                "contracts": len(target.contracts),
                "fixtures": len(cases),
                "formats": len(target.formats),
                "runtime_verified": False,
            },
            sort_keys=True,
        )
    )


if __name__ == "__main__":
    app()
