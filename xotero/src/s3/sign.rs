use hmac::{Hmac, Mac};
use reqwest::{Method, Url};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use time::format_description::well_known::Rfc3339;
use time::macros::format_description;
use time::OffsetDateTime;

use crate::domain::base64;

const ALGORITHM: &str = "AWS4-HMAC-SHA256";

pub struct Signer {
    pub region: String,
    pub access_key: String,
    pub secret_key: String,
}

struct Moment {
    time: String,
    scope: String,
}

impl Signer {
    pub fn url(
        &self,
        now: OffsetDateTime,
        seconds: u32,
        method: &Method,
        mut url: Url,
        query: &[(&str, &str)],
        headers: &[(&str, &str)],
    ) -> Url {
        let at = self.at(now);
        let host = match (url.host_str(), url.port()) {
            (Some(host), Some(port)) => format!("{host}:{port}"),
            (host, _) => host.unwrap_or_default().to_owned(),
        };
        let mut headers = [&[("host", host.as_str())], headers].concat();
        headers.sort_unstable();
        let names: Vec<_> = headers.iter().map(|(name, _)| *name).collect();
        let names = names.join(";");
        let lines: String = headers
            .iter()
            .map(|(name, value)| format!("{name}:{value}\n"))
            .collect();

        let credential = self.credential(&at);
        let seconds = seconds.to_string();
        let signing = [
            ("X-Amz-Algorithm", ALGORITHM),
            ("X-Amz-Credential", &credential),
            ("X-Amz-Date", &at.time),
            ("X-Amz-Expires", &seconds),
            ("X-Amz-SignedHeaders", &names),
        ];
        let mut query: Vec<_> = signing
            .iter()
            .chain(query)
            .map(|(name, value)| format!("{}={}", encoded(name), encoded(value)))
            .collect();
        query.sort_unstable();
        let query = query.join("&");

        let request = format!(
            "{method}\n{}\n{query}\n{lines}\n{names}\nUNSIGNED-PAYLOAD",
            url.path()
        );
        let text = format!(
            "{ALGORITHM}\n{}\n{}\n{}",
            at.time,
            at.scope,
            hex(&Sha256::digest(request))
        );
        let signature = self.signature(&at, &text);
        url.set_query(Some(&format!("{query}&X-Amz-Signature={signature}")));
        url
    }

    pub fn form(
        &self,
        now: OffsetDateTime,
        expires: OffsetDateTime,
        size: u32,
        fields: &[(&str, &str)],
    ) -> Vec<(String, String)> {
        let at = self.at(now);
        let credential = self.credential(&at);
        let signing = [
            ("x-amz-algorithm", ALGORITHM),
            ("x-amz-credential", &credential),
            ("x-amz-date", &at.time),
        ];
        let mut fields: Vec<_> = fields
            .iter()
            .chain(&signing)
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect();
        let mut conditions: Vec<Value> = fields
            .iter()
            .map(|(name, value)| json!({ name: value }))
            .collect();
        conditions.push(json!(["content-length-range", size, size]));
        let expires = expires.format(&Rfc3339).expect("a year of four digits");
        let policy = json!({ "expiration": expires, "conditions": conditions }).to_string();
        let policy = base64(policy.as_bytes());
        fields.push(("x-amz-signature".into(), self.signature(&at, &policy)));
        fields.push(("Policy".into(), policy));
        fields.sort_unstable();
        fields
    }

    fn at(&self, now: OffsetDateTime) -> Moment {
        let time = now
            .to_offset(time::UtcOffset::UTC)
            .format(format_description!(
                "[year][month][day]T[hour][minute][second]Z"
            ))
            .expect("a time has every part of the format");
        let scope = format!("{}/{}/s3/aws4_request", &time[..8], self.region);
        Moment { time, scope }
    }

    fn credential(&self, at: &Moment) -> String {
        format!("{}/{}", self.access_key, at.scope)
    }

    fn signature(&self, at: &Moment, text: &str) -> String {
        let secret = format!("AWS4{}", self.secret_key).into_bytes();
        let key = at
            .scope
            .split('/')
            .fold(secret, |key, part| hmac(&key, part));
        hex(&hmac(&key, text))
    }
}

fn hmac(key: &[u8], text: &str) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC takes a key of any length");
    mac.update(text.as_bytes());
    mac.finalize().into_bytes().to_vec()
}

fn encoded(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                char::from(byte).to_string()
            }
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    use time::macros::datetime;

    fn published() -> Signer {
        Signer {
            region: "us-east-1".into(),
            access_key: "AKIAIOSFODNN7EXAMPLE".into(),
            secret_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY".into(),
        }
    }

    #[test]
    fn a_url_has_the_signature_that_aws_publishes() {
        let url = published().url(
            datetime!(2013-05-24 00:00 UTC),
            86_400,
            &Method::GET,
            Url::parse("https://examplebucket.s3.amazonaws.com/test.txt").unwrap(),
            &[],
            &[],
        );
        assert_eq!(
            url.as_str(),
            "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256\
             &X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request\
             &X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host\
             &X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404"
        );
    }

    #[test]
    fn a_form_fixes_its_fields_its_size_and_its_end() {
        let form = published().form(
            datetime!(2015-12-29 00:00 UTC),
            datetime!(2015-12-29 00:05 UTC),
            21,
            &[("bucket", "files"), ("key", "a")],
        );
        let policy = r#"{"expiration":"2015-12-29T00:05:00Z","conditions":[{"bucket":"files"},{"key":"a"},{"x-amz-algorithm":"AWS4-HMAC-SHA256"},{"x-amz-credential":"AKIAIOSFODNN7EXAMPLE/20151229/us-east-1/s3/aws4_request"},{"x-amz-date":"20151229T000000Z"},["content-length-range",21,21]]}"#;
        let fields: Vec<_> = form.iter().map(|(name, _)| name.as_str()).collect();
        assert_eq!(
            fields,
            [
                "Policy",
                "bucket",
                "key",
                "x-amz-algorithm",
                "x-amz-credential",
                "x-amz-date",
                "x-amz-signature"
            ]
        );
        assert_eq!(form[0].1, base64(policy.as_bytes()));
    }

    #[test]
    fn a_policy_has_the_signature_that_aws_publishes() {
        let policy = "eyAiZXhwaXJhdGlvbiI6ICIyMDE1LTEyLTMwVDEyOjAwOjAwLjAwMFoiLA0KICAiY29uZGl0aW9ucyI6IFsNCiAgICB7ImJ1Y2tldCI6ICJzaWd2NGV4YW1wbGVidWNrZXQifSwNCiAgICBbInN0YXJ0cy13aXRoIiwgIiRrZXkiLCAidXNlci91c2VyMS8iXSwNCiAgICB7ImFjbCI6ICJwdWJsaWMtcmVhZCJ9LA0KICAgIHsic3VjY2Vzc19hY3Rpb25fcmVkaXJlY3QiOiAiaHR0cDovL3NpZ3Y0ZXhhbXBsZWJ1Y2tldC5zMy5hbWF6b25hd3MuY29tL3N1Y2Nlc3NmdWxfdXBsb2FkLmh0bWwifSwNCiAgICBbInN0YXJ0cy13aXRoIiwgIiRDb250ZW50LVR5cGUiLCAiaW1hZ2UvIl0sDQogICAgeyJ4LWFtei1tZXRhLXV1aWQiOiAiMTQzNjUxMjM2NTEyNzQifSwNCiAgICB7IngtYW16LXNlcnZlci1zaWRlLWVuY3J5cHRpb24iOiAiQUVTMjU2In0sDQogICAgWyJzdGFydHMtd2l0aCIsICIkeC1hbXotbWV0YS10YWciLCAiIl0sDQoNCiAgICB7IngtYW16LWNyZWRlbnRpYWwiOiAiQUtJQUlPU0ZPRE5ON0VYQU1QTEUvMjAxNTEyMjkvdXMtZWFzdC0xL3MzL2F3czRfcmVxdWVzdCJ9LA0KICAgIHsieC1hbXotYWxnb3JpdGhtIjogIkFXUzQtSE1BQy1TSEEyNTYifSwNCiAgICB7IngtYW16LWRhdGUiOiAiMjAxNTEyMjlUMDAwMDAwWiIgfQ0KICBdDQp9";
        let signer = published();
        let at = signer.at(datetime!(2015-12-29 00:00 UTC));
        assert_eq!(
            signer.signature(&at, policy),
            "8afdbf4008c03f22c2cd3cdb72e4afbb1f6a588f3255ac628749a66d7f09699e"
        );
    }
}
