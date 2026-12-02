import json
import os
import socket
import sys

import psycopg
import redis


def main() -> int:
    client = redis.Redis(
        host="127.0.0.1",
        port=int(os.environ["XOTERO_STREAM_REDIS_PORT"]),
        socket_connect_timeout=5,
        socket_timeout=5,
    )
    try:
        with psycopg.connect(
            os.environ["XOTERO_DATABASE_URL"], autocommit=True, connect_timeout=5
        ) as connection:
            connection.execute("LISTEN xotero_personal_item_version")
            client.ping()
            address = os.environ.get("NOTIFY_SOCKET")
            if address:
                address = "\0" + address[1:] if address.startswith("@") else address
                with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as notifier:
                    notifier.sendto(b"READY=1", address)
            for notice in connection.notifies():
                try:
                    user_id, version = json.loads(notice.payload)
                    if not all(
                        type(value) is int and value > 0 for value in (user_id, version)
                    ):
                        continue
                except (TypeError, ValueError):
                    continue
                topic = f"/users/{user_id}"
                client.publish(
                    topic,
                    json.dumps(
                        {"event": "topicUpdated", "topic": topic, "version": version}
                    ),
                )
    except (psycopg.Error, redis.RedisError, OSError):
        print("Personal item notification relay failed", file=sys.stderr)
        return 1
    finally:
        client.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
