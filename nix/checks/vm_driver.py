def bind_xotero_helpers(machine: BaseMachine):
    def psql(sql: str) -> str:
        escaped = sql.replace("'", "'\"'\"'")
        return machine.succeed(
            f"sudo -u xotero psql -v ON_ERROR_STOP=1 -At -d xotero -c '{escaped}'"
        ).strip()

    def restart_xotero() -> None:
        machine.succeed("systemctl reset-failed xotero.service")
        machine.succeed("systemctl restart xotero.service")
        machine.wait_for_unit("xotero.service")
        machine.wait_for_open_port(8189)

    return psql, restart_xotero
