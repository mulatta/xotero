const DOI_SUFFIX: usize = 200;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Identifier(String);

impl Identifier {
    pub fn parse(text: &str) -> Option<Self> {
        (doi(text) || isbn(text) || pmid(text) || arxiv(text)).then(|| Self(text.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

fn digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

fn doi(text: &str) -> bool {
    let Some((registrant, suffix)) = text
        .strip_prefix("10.")
        .and_then(|rest| rest.split_once('/'))
    else {
        return false;
    };
    digits(registrant)
        && (4..=9).contains(&registrant.len())
        && suffix.len() <= DOI_SUFFIX
        && suffix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-._;()/:<>[]+".contains(&byte))
        && suffix
            .split('/')
            .all(|part| !matches!(part, "" | "." | ".."))
        && !suffix.contains(":/")
        && !suffix.ends_with('.')
}

fn isbn(text: &str) -> bool {
    let value = |byte: u8| u32::from(byte - b'0');
    match text.as_bytes() {
        [body @ .., last] if body.len() == 9 && digits(&text[..9]) => {
            let check = match last {
                b'X' => 10,
                digit if digit.is_ascii_digit() => value(*digit),
                _ => return false,
            };
            let sum: u32 = body
                .iter()
                .zip((2..=10).rev())
                .map(|(digit, weight)| value(*digit) * weight)
                .sum();
            (sum + check).is_multiple_of(11)
        }
        all if all.len() == 13
            && digits(text)
            && (text.starts_with("978") || text.starts_with("979")) =>
        {
            let sum: u32 = all
                .iter()
                .zip([1, 3].into_iter().cycle())
                .map(|(digit, weight)| value(*digit) * weight)
                .sum();
            sum.is_multiple_of(10)
        }
        _ => false,
    }
}

fn pmid(text: &str) -> bool {
    digits(text) && text.len() <= 9 && !text.starts_with('0')
}

fn arxiv(text: &str) -> bool {
    let (id, version) = match text.split_once('v') {
        Some((id, version)) => (id, Some(version)),
        None => (text, None),
    };
    let Some((month, number)) = id.split_once('.') else {
        return false;
    };
    month.len() == 4
        && digits(month)
        && matches!(
            &month[2..],
            "01" | "02" | "03" | "04" | "05" | "06" | "07" | "08" | "09" | "10" | "11" | "12"
        )
        && digits(number)
        && (4..=5).contains(&number.len())
        && version.is_none_or(|version| digits(version) && version.len() <= 3)
}

#[cfg(test)]
mod tests {
    use super::Identifier;

    #[test]
    fn each_of_the_four_forms_is_kept_as_it_was_sent() {
        for text in [
            "10.1234/example.5678",
            "10.1002/(SICI)1097-4571(199205)43:4<284::AID-ASI3>3.0.CO;2-0",
            "10.123456789/a/b_c+d[e]",
            "0306406152",
            "080442957X",
            "9780306406157",
            "9791090636071",
            "1",
            "123456789",
            "2301.12345",
            "0704.0001",
            "2301.12345v2",
        ] {
            let identifier = Identifier::parse(text);
            assert_eq!(identifier.as_ref().map(Identifier::as_str), Some(text));
        }
    }

    #[test]
    fn an_address_is_no_identifier() {
        for text in [
            "http://example.test/",
            "https://example.test/10.1234/abc",
            "https://doi.org/10.1234/abc",
            "//example.test/10.1234/abc",
            "ftp://example.test",
            "file:///etc/passwd",
            "192.0.2.7",
            "192.0.2.7:8080",
            "[2001:db8::1]",
            "[::1]:5432",
            "2001:db8::1",
            "example.test",
            "example.test:9000",
            "localhost",
            "localhost:5432",
            "math.GT/0309136",
            "hep-th/9901001",
            "user@example.test",
        ] {
            assert!(Identifier::parse(text).is_none(), "{text}");
        }
    }

    #[test]
    fn a_doi_that_hides_an_address_is_no_identifier() {
        for text in [
            "10.1234/http://example.test/x",
            "10.1234/https://example.test",
            "10.1234///example.test/x",
            "10.1234/x//example.test",
            "10.1234/http:/example.test",
            "10.1234/a@example.test",
            "10.1234/a?url=http://example.test",
            "10.1234/a#http://example.test",
            "10.1234/a%2F%2Fexample.test",
            "10.1234/a\\\\example.test",
            "10.1234/../../web",
            "10.1234/a/./b",
            "10.1234/a/",
            "10.1234/",
            "10.1234/a b",
            "10.1234/a\nhttp://example.test",
            "10.1234/a\u{e9}",
            "10.1234/a.",
            "10.1234.10/a",
            "10.123/a",
            "10.1234567890/a",
            "10/abcde",
            "doi:10.1234/abc",
            " 10.1234/abc",
            "10.1234/abc ",
        ] {
            assert!(Identifier::parse(text).is_none(), "{text:?}");
        }
        let long = format!("10.1234/{}", "a".repeat(201));
        assert!(Identifier::parse(&long).is_none());
        let longest = format!("10.1234/{}", "a".repeat(200));
        assert!(Identifier::parse(&longest).is_some());
    }

    #[test]
    fn a_number_with_a_wrong_check_digit_or_length_is_no_identifier() {
        for text in [
            "0306406153",
            "9780306406158",
            "9770306406157",
            "978-0-306-40615-7",
            "030640615x",
            "1234567890",
            "12345678901",
            "0",
            "012",
            "",
            "2313.12345",
            "2300.12345",
            "2301.123",
            "2301.123456",
            "2301.12345v",
            "2301.12345v1234",
            "arXiv:2301.12345",
            "12 34",
            "1,2",
        ] {
            assert!(Identifier::parse(text).is_none(), "{text:?}");
        }
    }
}
