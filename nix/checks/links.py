"""Check that every relative link of the Markdown files leads to a file and a heading.

Usage: links.py <root> <file or folder>...
"""

import re
import sys
from pathlib import Path

FENCE = re.compile(r"^\s*(```|~~~)")
HEADING = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
CODE = re.compile(r"`[^`]*`")
LINK = re.compile(
    r"\[(?:[^\]\[]|\[[^\]]*\])*\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)"
)
INLINE = re.compile(r"\[([^\]]*)\]\([^)]*\)")
DROPPED = re.compile(r"[^\w\- ]")
OUTSIDE = re.compile(r"^[a-z][a-z0-9+.-]*:")


def prose(path: Path) -> list[tuple[int, str]]:
    lines = []
    fenced = False
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if FENCE.match(line):
            fenced = not fenced
        elif not fenced:
            lines.append((number, line))
    return lines


def slug(heading: str) -> str:
    text = INLINE.sub(r"\1", heading).replace("`", "")
    return DROPPED.sub("", text.lower()).replace(" ", "-")


def anchors(path: Path) -> set[str]:
    seen: dict[str, int] = {}
    found = set()
    for _, line in prose(path):
        match = HEADING.match(line)
        if not match:
            continue
        name = slug(match.group(2))
        count = seen.get(name, 0)
        seen[name] = count + 1
        found.add(name if count == 0 else f"{name}-{count}")
    return found


def targets(path: Path) -> list[tuple[int, str]]:
    kept = prose(path)
    text = "\n".join(CODE.sub("", line) for _, line in kept)
    return [
        (kept[text.count("\n", 0, match.start())][0], match.group(1))
        for match in LINK.finditer(text)
    ]


def broken(root: Path, path: Path, known: dict[Path, set[str]]) -> list[str]:
    faults = []
    for number, target in targets(path):
        if OUTSIDE.match(target):
            continue
        name, _, anchor = target.partition("#")
        file = (path.parent / name).resolve() if name else path
        where = f"{path.relative_to(root)}:{number}: {target}"
        if not file.is_relative_to(root) or not file.exists():
            faults.append(f"{where}: no such file")
        elif anchor and file.suffix == ".md":
            if file not in known:
                known[file] = anchors(file)
            if anchor not in known[file]:
                faults.append(f"{where}: no such heading")
    return faults


def main(arguments: list[str]) -> int:
    root = Path(arguments[0]).resolve()
    files: list[Path] = []
    for name in arguments[1:]:
        path = (root / name).resolve()
        files.extend(sorted(path.rglob("*.md")) if path.is_dir() else [path])
    known: dict[Path, set[str]] = {}
    faults = [fault for path in files for fault in broken(root, path, known)]
    links = sum(len(targets(path)) for path in files)
    for fault in faults:
        print(fault)
    print(f"{len(files)} files, {links} links, {len(faults)} broken")
    return 1 if faults else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
