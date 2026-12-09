use std::collections::BTreeSet;

use serde_json::{Map, Value};

use super::api::Response;
use super::ids::{LibraryVersion, ObjectKey};

#[derive(Debug, PartialEq)]
pub enum Outcome {
    Changed {
        key: ObjectKey,
        version: LibraryVersion,
        data: Map<String, Value>,
    },
    Unchanged(ObjectKey),
    Failed {
        key: Option<String>,
        code: u16,
    },
}

#[derive(Debug)]
pub struct WriteReport {
    pub version: LibraryVersion,
    pub outcomes: Vec<Outcome>,
}

fn map<'a>(report: &'a Value, name: &str) -> Result<&'a Map<String, Value>, String> {
    report[name]
        .as_object()
        .ok_or_else(|| format!("{name} is not an object"))
}

fn key(value: &Value, label: &str) -> Result<ObjectKey, String> {
    value
        .as_str()
        .ok_or_else(|| format!("{label} is not a string"))
        .and_then(ObjectKey::parse)
}

fn version(value: &Value, label: &str) -> Result<i64, String> {
    value
        .as_i64()
        .ok_or_else(|| format!("{label} is not an integer"))
}

impl WriteReport {
    pub fn parse(submitted: &Value, response: &Response) -> Result<Self, String> {
        let submitted = submitted.as_array().ok_or("submitted body is not a list")?;
        let header = response.version().map_err(|e| format!("{e:?}"))?;
        let report: Value = serde_json::from_slice(&response.body).map_err(|e| e.to_string())?;
        let successful = map(&report, "successful")?;
        let success = map(&report, "success")?;
        let unchanged = map(&report, "unchanged")?;
        let failed = map(&report, "failed")?;
        if successful.keys().ne(success.keys()) {
            return Err("successful and success name different indices".into());
        }
        let mut indices = BTreeSet::new();
        for index in successful
            .keys()
            .chain(unchanged.keys())
            .chain(failed.keys())
        {
            let index: usize = index
                .parse()
                .map_err(|_| format!("index {index:?} is not a number"))?;
            if !indices.insert(index) {
                return Err(format!("index {index} has two outcomes"));
            }
        }
        if !indices.iter().copied().eq(0..submitted.len()) {
            return Err(format!(
                "outcomes for {indices:?}, submitted {}",
                submitted.len()
            ));
        }
        let mut outcomes = Vec::with_capacity(submitted.len());
        let mut newest = None;
        for (index, item) in submitted.iter().enumerate() {
            let label = index.to_string();
            let outcome = if let Some(wrapper) = successful.get(&label) {
                let data = wrapper["data"]
                    .as_object()
                    .ok_or_else(|| format!("{label}: data is not an object"))?;
                let changed = key(&wrapper["key"], &label)?;
                if key(&success[&label], &label)? != changed
                    || key(&data["key"], &label)? != changed
                {
                    return Err(format!("{label}: key, success and data.key differ"));
                }
                if item
                    .get("key")
                    .is_some_and(|sent| sent != &changed.to_string())
                {
                    return Err(format!("{label}: changed {changed:?}, submitted {item}"));
                }
                let written = version(&wrapper["version"], &label)?;
                if data.get("version") != Some(&Value::from(written))
                    || written <= 0
                    || written > header.get()
                {
                    return Err(format!("{label}: version {written}, header {header}"));
                }
                let previous = item.get("version").map_or(Ok(0), |v| version(v, &label))?;
                if written <= previous {
                    return Err(format!("{label}: version {written} after {previous}"));
                }
                let fields = item.as_object().ok_or_else(|| format!("{label}: {item}"))?;
                for (field, value) in fields.iter().filter(|(field, _)| *field != "version") {
                    if data.get(field) != Some(value) {
                        return Err(format!("{label}: submitted {field} {value}, data {data:?}"));
                    }
                }
                newest = newest.max(Some(written));
                Outcome::Changed {
                    key: changed,
                    version: LibraryVersion::new(written),
                    data: data.clone(),
                }
            } else if let Some(same) = unchanged.get(&label) {
                Outcome::Unchanged(key(same, &label)?)
            } else {
                let failure = &failed[&label];
                let code = failure["code"]
                    .as_u64()
                    .and_then(|code| u16::try_from(code).ok())
                    .ok_or_else(|| format!("{label}: failure code {failure}"))?;
                if !failure["message"].is_string() {
                    return Err(format!("{label}: failure message {failure}"));
                }
                let failed_key = match &failure["key"] {
                    Value::Null => None,
                    Value::String(sent) => Some(sent.clone()),
                    other => return Err(format!("{label}: failure key {other}")),
                };
                Outcome::Failed {
                    key: failed_key,
                    code,
                }
            };
            outcomes.push(outcome);
        }
        if newest.is_some_and(|newest| newest != header.get()) {
            return Err(format!("newest write {newest:?}, header {header}"));
        }
        Ok(Self {
            version: header,
            outcomes,
        })
    }
}
