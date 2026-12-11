import json
import socket
import ssl
import sys
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor

CA = "/run/web-library-tls/ca.pem"
TICK = 5.0
LIMIT = 120.0


def connect(host: str) -> ssl.SSLSocket:
    context = ssl.create_default_context(cafile=CA)
    raw = socket.create_connection(("127.0.0.1", 443))
    sock = context.wrap_socket(raw, server_hostname=host)
    sock.settimeout(1)
    return sock


def wait_closed(
    sock: ssl.SSLSocket, tick: Callable[[], None] | None = None
) -> tuple[float, bytes]:
    received = b""
    started = time.monotonic()
    next_tick = started + TICK
    while time.monotonic() - started < LIMIT:
        try:
            chunk = sock.recv(4096)
        except TimeoutError:
            chunk = None
        except (ConnectionResetError, ssl.SSLError):
            return time.monotonic(), received
        if chunk == b"":
            return time.monotonic(), received
        if chunk:
            received += chunk
        if tick and time.monotonic() >= next_tick:
            next_tick += TICK
            try:
                tick()
            except (BrokenPipeError, ConnectionResetError, ssl.SSLError):
                return time.monotonic(), received
    raise AssertionError(f"connection still open after {LIMIT} s: {received!r}")


def slow_header(host: str, path: str) -> dict[str, float]:
    started = time.monotonic()
    sock = connect(host)
    sock.sendall(f"GET {path} HTTP/1.1\r\nHost: {host}\r\nX-Slow: ".encode())
    closed, _ = wait_closed(sock, lambda: sock.sendall(b"a"))
    return {"header": closed - started}


def slow_body(host: str, path: str) -> dict[str, float]:
    sock = connect(host)
    sock.sendall(
        f"POST {path} HTTP/1.1\r\nHost: {host}\r\nContent-Length: 8\r\n\r\n".encode()
    )
    started = last = time.monotonic()
    pending = [b"a", b"b", b"c"]

    def tick() -> None:
        nonlocal last
        if pending:
            sock.sendall(pending.pop())
            last = time.monotonic()

    sock.sendall(b"z")
    closed, _ = wait_closed(sock, tick)
    return {
        "body_since_headers": closed - started,
        "body_since_last_byte": closed - last,
    }


def idle_keepalive(host: str, path: str) -> dict[str, float]:
    sock = connect(host)
    sock.sendall(
        f"POST {path} HTTP/1.1\r\nHost: {host}\r\nContent-Length: 4\r\n\r\ntest".encode()
    )
    response = b""
    deadline = time.monotonic() + LIMIT
    while b"Not found" not in response:
        assert time.monotonic() < deadline, response
        try:
            chunk = sock.recv(4096)
        except TimeoutError:
            continue
        assert chunk, response
        response += chunk
    answered = time.monotonic()
    closed, extra = wait_closed(sock)
    assert response.startswith(b"HTTP/1.1 404 "), response
    assert extra == b"", extra
    return {"keepalive": closed - answered}


def main() -> None:
    host, marker = sys.argv[1], sys.argv[2]
    cases = (
        (slow_header, f"{marker}-header"),
        (slow_body, f"{marker}-body"),
        (idle_keepalive, f"{marker}-control"),
    )
    results: dict[str, float] = {}
    with ThreadPoolExecutor(len(cases)) as pool:
        for future in [pool.submit(case, host, path) for case, path in cases]:
            results.update(future.result())
    print(json.dumps(results))


if __name__ == "__main__":
    main()
