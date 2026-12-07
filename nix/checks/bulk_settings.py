from collections.abc import Callable


def verify_bulk_settings(
    scope_path: str,
    write: Callable[[str, str, str | None, int | str | None], str],
    read_json: Callable[[str], dict[str, object]],
    read_version: Callable[[], int],
) -> None:
    settings_path = f"{scope_path}/settings"
    delete_path = f"{settings_path}?settingKey=bulkSetting"

    before_write = read_version()
    write_status = write(
        settings_path, "POST", '{"bulkSetting":{"value":"saved"}}', None
    )
    assert write_status == "204", ("unguarded POST", write_status)
    bulk_version = read_version()
    assert bulk_version == before_write + 1
    settings = read_json(settings_path)
    assert settings["bulkSetting"] == {"value": "saved", "version": bulk_version}

    for guard, expected_status in ((before_write, "412"), ("invalid", "400")):
        for method, path, body in (
            ("POST", settings_path, '{"bulkSetting":{"value":"rejected"}}'),
            ("DELETE", delete_path, None),
        ):
            status = write(path, method, body, guard)
            assert status == expected_status, (method, guard, status)
            assert read_version() == bulk_version
            assert read_json(settings_path) == settings

    delete_status = write(delete_path, "DELETE", None, None)
    assert delete_status == "204", ("unguarded DELETE", delete_status)
    assert read_version() == bulk_version + 1
    assert "bulkSetting" not in read_json(settings_path)
    assert read_json(f"{scope_path}/deleted?since={bulk_version}")["settings"] == [
        "bulkSetting"
    ]
