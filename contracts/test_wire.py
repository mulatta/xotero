import json

import pytest
from fixtures import ContractError, validate_fixture
from models import Contract, Fixture
from test_validator import DATA
from wire import validate_wire


def test_admin_group_update_uses_the_listed_group_version():
    examples = {
        entry["contract"]: entry
        for entry in json.loads((DATA / "global.json").read_text())
    }
    listing = examples["global.admin.groups.list"]["response"]
    update = examples["global.admin.groups.patch"]["request"]
    assert isinstance(listing["body"], list)
    assert listing["headers"]["Total-Results"] == str(len(listing["body"]))
    group = next(
        entry
        for entry in listing["body"]
        if update["path"] == f"/xotero/admin/groups/{entry['groupID']}"
    )
    assert update["headers"]["If-Match"] == f'"{group["version"]}"'


def write_case(scope="personal"):
    source = next(
        c
        for c in json.loads((DATA / "web-api.json").read_text())["contracts"]
        if c["id"] == scope + ".items.bulk.create-no-condition"
    )
    contract = Contract.model_validate(source)
    item = {"key": "ABCD2222", "version": 0, "itemType": "book", "title": "Research"}
    canonical = {**item, "version": 18}
    fixture = Fixture.model_validate(
        {
            "contract": contract.id,
            "scope": scope,
            "kind": "expected-contract",
            "request": {
                "method": "POST",
                "path": "/users/101/items"
                if scope == "personal"
                else "/groups/303/items",
                "authorization": contract.authorization.model_dump(),
                "format": "json",
                "query": {},
                "headers": {"Zotero-API-Key": "fixture-alice-key"},
                "body": [item],
            },
            "response": {
                "status": 200,
                "headers": contract.headers,
                "body": {
                    "success": {"0": item["key"]},
                    "successful": {
                        "0": {
                            "key": item["key"],
                            "version": 18,
                            "data": canonical,
                            "links": {},
                            "meta": {},
                        }
                    },
                    "unchanged": {},
                    "failed": {},
                },
            },
        }
    )
    return contract, fixture


def test_item_response_omits_only_manual_tag_types():
    contract, fixture = write_case()
    raw = fixture.model_dump()
    raw["request"]["body"][0]["tags"] = [
        {"tag": "frost", "type": 0},
        {"tag": "snow", "type": 1},
    ]
    tags = [{"tag": "frost"}, {"tag": "snow", "type": 1}]
    raw["response"]["body"]["successful"]["0"]["data"]["tags"] = tags
    validate_wire(contract, Fixture.model_validate(raw))
    del tags[1]["type"]
    with pytest.raises(ContractError, match="submitted field tags"):
        validate_wire(contract, Fixture.model_validate(raw))


@pytest.mark.parametrize("scope", ["personal", "private-group"])
@pytest.mark.parametrize("forbidden", ["O", "0", "1"])
@pytest.mark.parametrize(
    "location",
    [
        "path",
        "submitted",
        "canonical",
        "selection",
        "parent",
        "collection",
        "tombstone",
    ],
)
def test_forbidden_object_key_rejected(scope, forbidden, location):
    contract, original = write_case(scope)
    raw = original.model_dump()
    bad_key = forbidden + "BCD2222"
    match location:
        case "path":
            path = raw["request"]["path"] + "/" + bad_key + "/children"
            contract = contract.model_copy(
                update={
                    "path": path,
                    "method": "GET",
                    "body": "none",
                    "envelope": "list",
                }
            )
            raw["request"].update(path=path, method="GET", body=None)
            raw["response"]["body"] = [raw["response"]["body"]["successful"]["0"]]
        case "submitted":
            raw["request"]["body"][0]["key"] = bad_key
        case "canonical":
            raw["response"]["body"]["successful"]["0"]["data"]["key"] = bad_key
        case "selection":
            contract = contract.model_copy(update={"query": {"itemKey": bad_key}})
            raw["request"]["query"] = {"itemKey": bad_key}
        case "parent":
            raw["request"]["body"][0]["parentItem"] = bad_key
        case "collection":
            raw["request"]["body"][0]["collections"] = [bad_key]
        case "tombstone":
            path = raw["request"]["path"].rsplit("/", 1)[0] + "/deleted"
            contract = contract.model_copy(
                update={
                    "path": path,
                    "method": "GET",
                    "body": "none",
                    "envelope": "deleted",
                }
            )
            raw["request"].update(path=path, method="GET", body=None)
            raw["response"]["body"] = {
                "items": [bad_key],
                "collections": [],
                "searches": [],
                "tags": [],
                "settings": [],
            }
    altered = Fixture.model_validate(raw)
    with pytest.raises(ContractError):
        validate_fixture(contract, altered)


@pytest.mark.parametrize("scope", ["personal", "private-group"])
@pytest.mark.parametrize(
    "change",
    ["key", "title", "version", "note", "annotation", "trash", "index", "overlap"],
)
def test_successful_write_must_match_submitted_object(scope, change):
    contract, original = write_case(scope)
    raw = original.model_dump()
    submitted = raw["request"]["body"][0]
    returned = raw["response"]["body"]["successful"]["0"]
    match change:
        case "key":
            raw["response"]["body"]["success"]["0"] = "EFGH2222"
            returned["key"] = returned["data"]["key"] = "EFGH2222"
        case "title":
            submitted["title"] = "Changed title"
        case "version":
            returned["version"] = returned["data"]["version"] = 0
        case "note":
            submitted.update(itemType="note", note="<p>New note</p>")
        case "annotation":
            submitted.update(
                itemType="annotation", annotationType="highlight", annotationText="New"
            )
        case "trash":
            submitted["deleted"] = 1
        case "index":
            raw["response"]["body"]["successful"]["1"] = raw["response"]["body"][
                "successful"
            ].pop("0")
            raw["response"]["body"]["success"]["1"] = raw["response"]["body"][
                "success"
            ].pop("0")
        case "overlap":
            raw["response"]["body"]["failed"]["0"] = {
                "key": submitted["key"],
                "code": 400,
            }
    altered = Fixture.model_validate(raw)
    with pytest.raises(ContractError):
        validate_fixture(contract, altered)


@pytest.mark.parametrize(
    ("keys", "unchanged"),
    [
        (["ABCD2222"], {}),
        (["ABCD2222", "EFGH2222", "JKLM2222"], {"0": "ABCD2222", "2": "JKLM2222"}),
    ],
    ids=["only-index-missing", "middle-index-missing"],
)
def test_bulk_write_rejects_missing_outcome(keys, unchanged):
    contract, original = write_case()
    raw = original.model_dump()
    raw["request"]["body"] = [{"key": key} for key in keys]
    raw["response"]["body"].update(success={}, successful={}, unchanged=unchanged)
    with pytest.raises(ContractError):
        validate_fixture(contract, Fixture.model_validate(raw))


def test_bulk_write_accepts_multiple_successes_and_mixed_outcomes():
    contract, original = write_case()
    raw = original.model_dump()
    raw["request"]["body"].extend(
        [{"key": "EFGH2222"}, {"key": "JKLM2222"}, {"key": "PQRS2222"}]
    )
    report = raw["response"]["body"]
    report["success"]["1"] = "EFGH2222"
    report["successful"]["1"] = {
        "key": "EFGH2222",
        "version": 18,
        "data": {"key": "EFGH2222", "version": 18},
    }
    report["unchanged"]["2"] = "JKLM2222"
    report["failed"]["3"] = {"key": "PQRS2222", "code": 400}
    assert validate_fixture(contract, Fixture.model_validate(raw)) is None


def test_empty_bulk_write_has_no_wire_outcomes():
    contract, original = write_case()
    raw = original.model_dump()
    raw["request"]["body"] = []
    raw["response"]["body"].update(success={}, successful={})
    assert validate_wire(contract, Fixture.model_validate(raw)) is None


@pytest.mark.parametrize("scope", ["personal", "private-group"])
@pytest.mark.parametrize("family", ["collections", "searches"])
def test_keys_format_rejects_json_mime_even_when_contract_agrees(scope, family):
    contract, original = write_case(scope)
    path = original.request.path.rsplit("/", 1)[0] + "/" + family
    headers = {"Content-Type": "application/json"}
    contract = contract.model_copy(
        update={
            "path": path,
            "method": "GET",
            "body": "none",
            "envelope": "keys",
            "format": "keys",
            "headers": headers,
        }
    )
    raw = original.model_dump()
    raw["request"].update(method="GET", path=path, format="keys", body=None)
    raw["response"].update(headers=headers, body="ABCD2222\n")
    with pytest.raises(ContractError):
        validate_fixture(contract, Fixture.model_validate(raw))


@pytest.mark.parametrize("scope", ["personal", "private-group"])
def test_hierarchy_fixtures_select_children_of_the_requested_parent(scope):
    cases = {
        entry["contract"].removeprefix(scope + "."): entry
        for entry in json.loads((DATA / (scope + ".json")).read_text())
    }
    for target, listing, parent_field in [
        ("item-children.json", "items.json", "parentItem"),
        ("collections.children", "collections.list.json", "parentCollection"),
    ]:
        case = cases[target]
        parent = case["request"]["path"].split("/")[-2]
        children = [
            obj
            for obj in cases[listing]["response"]["body"]
            if obj["data"].get(parent_field) == parent
        ]
        assert children
        assert case["response"]["body"] == children
        assert case["response"]["headers"]["Total-Results"] == str(len(children))
        assert 'rel="next"' not in case["response"]["headers"].get("Link", "")
        if target == "item-children.json":
            keys = [obj["key"] for obj in children]
            assert cases["item-children.keys"]["response"]["body"].splitlines() == keys
            assert cases["item-children.versions"]["response"]["body"] == {
                obj["key"]: obj["version"] for obj in children
            }


@pytest.mark.parametrize("scope", ["personal", "private-group"])
def test_selected_fixtures_use_the_current_item_and_a_trashed_item(scope):
    cases = {
        entry["contract"].removeprefix(scope + "."): entry
        for entry in json.loads((DATA / (scope + ".json")).read_text())
    }
    for target, source in [
        ("items.selected-details", "items.stable-page"),
        ("items.trash-selected", "items-trash.json"),
    ]:
        fixture = cases[target]
        keys = fixture["request"]["query"]["itemKey"].split(",")
        expected = [
            obj for obj in cases[source]["response"]["body"] if obj["key"] in keys
        ]
        assert expected
        assert fixture["response"]["body"] == expected
        assert fixture["response"]["headers"]["Total-Results"] == str(len(expected))


@pytest.mark.parametrize("scope", ["personal", "private-group"])
def test_conditional_object_writes_start_with_the_version_returned_by_get(scope):
    cases = {
        row["contract"].removeprefix(scope + "."): row
        for row in json.loads((DATA / (scope + ".json")).read_text())
    }
    for kind in ["item", "collection", "search"]:
        read = cases[kind + ".get"]
        obj = read["response"]["body"]
        for method in ["put", "patch", "delete"]:
            case = cases[kind + "." + method]
            request = case["request"]
            assert request["path"] == read["request"]["path"]
            assert (
                int(request["headers"]["If-Unmodified-Since-Version"]) == obj["version"]
            )
            if request["body"] is not None:
                assert request["body"]["key"] == obj["key"]
                assert request["body"]["version"] == obj["version"]
                assert any(obj["data"].get(k) != v for k, v in request["body"].items())
            assert (
                int(case["response"]["headers"]["Last-Modified-Version"])
                > obj["version"]
            )


@pytest.mark.parametrize("scope", ["personal", "private-group"])
def test_tag_filters_follow_the_seeded_items_in_each_result(scope):
    cases = {
        row["contract"].removeprefix(scope + "."): row
        for row in json.loads((DATA / (scope + ".json")).read_text())
    }
    for suffix in ["library", "items", "top", "collection", "trash"]:
        case = cases["tags." + suffix]
        tags = case["response"]["body"]
        assert [tag["tag"] for tag in tags] == (
            [] if suffix == "trash" else ["systems"]
        )
        assert case["response"]["headers"]["Total-Results"] == str(len(tags))
        for tag in tags:
            library = case["request"]["path"].split("/")[:3]
            assert tag["links"]["self"]["href"].endswith(
                "/".join([*library, "tags", tag["tag"]])
            )
