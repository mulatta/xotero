import json
import shlex
import uuid

title = f"Reference library book {uuid.uuid4().hex}"
start_all()
api.wait_for_unit("rustfs.service")
api.wait_until_succeeds("aws s3 ls")
api.succeed("aws s3 mb s3://zotero")
api.wait_for_unit("xotero.service")
api.wait_for_unit("dex.service")
api.wait_for_unit("nginx.service")
api.wait_for_unit("oauth2-proxy.service")
api.wait_for_open_port(4180)
library.wait_for_unit("nginx.service")
library.wait_for_open_port(443)

seed = f"""
    insert into object (library_id, kind, key, version, data)
    select library_id, 'item', 'REFBQQK2', 0,
           jsonb_build_object('key', 'REFBQQK2', 'version', 0, 'itemType', 'book',
                              'title', '{title}', 'creators', jsonb_build_array(),
                              'tags', jsonb_build_array(jsonb_build_object('tag', '100%, R&D / A+B')))
    from personal_libraries where user_id = 101;
"""
api.succeed(f"sudo -u xotero psql -v ON_ERROR_STOP=1 -d xotero -c {shlex.quote(seed)}")

with subtest("The UI host and the API host install separately"):
    library.fail("systemctl cat xotero.service")
    asset = api.succeed(
        "curl --silent --show-error --output /dev/null --write-out '%{http_code}' "
        "https://api.example.test/static/web-library/zotero-web-library.js"
    )
    assert asset == "404", asset
    page = library.succeed(
        "curl --fail --silent --show-error --cacert /etc/xotero-reference/ca.pem "
        "https://library.example.test/groups/909/items"
    )
    assert '"apiOrigin":"https://api.example.test"' in page, page

with subtest("A reader signs in through the identity proxy and edits from every tab"):
    status, output = library.execute(
        "cd /etc/xotero-reference && python reference.py " + shlex.quote(title)
    )
    print(output, flush=True)
    library.copy_from_machine("/tmp/web-library-reference.json")
    assert status == 0, output
    result = json.loads(library.succeed("cat /tmp/web-library-reference.json"))
    print("lost session cookie sign-in:", result["lostSessionCookieSignIn"], flush=True)

with subtest("xotero maps the verified OIDC claims to the seeded user"):
    sessions = api.succeed(
        "sudo -u xotero psql -At -d xotero -c "
        + shlex.quote(
            "select count(*) from web_sessions "
            "where issuer = 'https://id.example.test' and user_id = 101"
        )
    ).strip()
    assert int(sessions) >= 3, sessions

with subtest("The identity proxy sends the browser to the identity provider once"):
    sign_ins = api.succeed("cat /var/log/nginx/sign-in.log").splitlines()
    starts = [line for line in sign_ins if line.split()[1] == "/oauth2/start"]
    assert len(starts) == 1, sign_ins

with subtest("The API proxy forwards preflights to xotero"):
    preflights = api.succeed("cat /var/log/nginx/api-preflight.log").splitlines()
    api.copy_from_machine("/var/log/nginx/api-preflight.log")
    for path in ("/xotero/web/session", "/xotero/web/api/users/101/items"):
        forwarded = [
            line.split()
            for line in preflights
            if line.split()[1] == path and line.split()[3] != "-"
        ]
        assert forwarded and all(200 <= int(fields[3]) < 300 for fields in forwarded), (
            preflights
        )

with subtest("The UI host receives no credentials"):
    received = library.succeed("cat /var/log/nginx/ui-requests.log").splitlines()
    assert received and all(line.split()[-1] == "absent" for line in received), received
