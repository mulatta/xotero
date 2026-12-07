import subprocess


def sql(query: str) -> str:
    return subprocess.check_output(
        [
            "sudo",
            "-u",
            "xotero",
            "psql",
            "-XqAt",
            "-v",
            "ON_ERROR_STOP=1",
            "-d",
            "xotero",
        ],
        input=query,
        text=True,
    ).strip()
