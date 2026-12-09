use std::time::{Duration, Instant};

use reqwest::StatusCode;
use serde_json::json;

use crate::support::api::Api;
use crate::support::baseline::{
    baseline_server, filtered_books, BulkSettings, SingleObject, PAGE_SIZES, SETTING_KEYS, WARMUPS,
};
use crate::support::fixtures::Scope;
use crate::support::ids::{ApiToken, ObjectKey};
use crate::support::services::Services;

const SAMPLES: usize = 30;

fn environment(probe: &str) {
    let load = std::fs::read_to_string("/proc/loadavg").unwrap_or_default();
    println!(
        "\n{probe}_ENV {}",
        json!({
            "cpu_count": std::thread::available_parallelism().map_or(0, |n| n.get()),
            "load_average": load.trim(),
            "build_id": std::env::var("XOTERO_BIN").unwrap_or_default(),
            "warmups": WARMUPS,
            "samples": SAMPLES,
        })
    );
}

fn summary(mut times: Vec<Duration>) -> String {
    assert_eq!(times.len(), SAMPLES);
    times.sort_unstable();
    let ms = |time: Duration| format!("{:.3}", time.as_secs_f64() * 1000.0);
    format!(
        "samples {} http_p95_ms {} http_min_ms {} http_max_ms {}",
        times.len(),
        ms(times[(SAMPLES * 95).div_ceil(100) - 1]),
        ms(times[0]),
        ms(times[SAMPLES - 1]),
    )
}

#[tokio::test]
#[ignore = "latency probe; nix build .#checks.x86_64-linux.integration.perf runs it"]
async fn filtered_item_listing_latency() {
    let services = Services::dedicated().await;
    let (server, key) = baseline_server(&services).await;
    let api = server.api();
    let shapes: Vec<(Scope, usize)> = Scope::BOTH
        .iter()
        .flat_map(|&scope| PAGE_SIZES.map(|limit| (scope, limit)))
        .collect();
    environment("A01_FILTERED_LISTING");
    for _ in 0..WARMUPS {
        for &(scope, limit) in &shapes {
            filtered_books(&api, &key, scope, limit).await;
        }
    }
    let mut samples = vec![Vec::new(); shapes.len()];
    for _ in 0..SAMPLES {
        for (times, &(scope, limit)) in samples.iter_mut().zip(&shapes) {
            times.push(filtered_books(&api, &key, scope, limit).await);
        }
    }
    for (times, (scope, limit)) in samples.into_iter().zip(shapes) {
        println!(
            "A01_FILTERED_LISTING {} limit {limit} {}",
            scope.name(),
            summary(times)
        );
    }
}

async fn generated_title_page(api: &Api, key: &ApiToken, scope: Scope, limit: usize) -> Duration {
    let path = scope.library().path(&format!(
        "/items/top?tag=generated-title-probe&sort=title&direction=asc&limit={limit}"
    ));
    let started = Instant::now();
    let response = api.get(&path).key(key).send().await;
    let elapsed = started.elapsed();
    assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
    assert_eq!(response.single("Total-Results"), Ok("25"), "{path}");
    assert_eq!(
        response.json().as_array().map(Vec::len),
        Some(limit),
        "{path}"
    );
    elapsed
}

#[tokio::test]
#[ignore = "latency probe; nix build .#checks.x86_64-linux.integration.perf runs it"]
async fn generated_item_title_listing_latency() {
    let services = Services::dedicated().await;
    let (server, key) = baseline_server(&services).await;
    for scope in Scope::BOTH {
        server.sql(&format!(
            "insert into object (library_id, kind, key, version, data)
             select {library}, 'item', fixture_key, {version},
               jsonb_build_object('key', fixture_key, 'version', {version},
                 'itemType', case when n % 2 = 0 then 'letter' else 'interview' end,
                 'creators', jsonb_build_array(jsonb_build_object('lastName', 'Fixture ' || n,
                   'creatorType', case when n % 2 = 0 then 'author' else 'interviewee' end)),
                 'tags', '[{{\"tag\":\"generated-title-probe\"}}]'::jsonb)
             from generate_series(1, 25) n
             cross join lateral (
                 select 'GENSRT2' || substr('23456789ABCDEFGHIJKLMNPQRSTUVWXYZ', n, 1)
             ) fixture(fixture_key)",
            library = scope.id(),
            version = server.library_version(scope.id()).get(),
        ));
    }
    let api = server.api();
    let shapes: Vec<(Scope, usize)> = Scope::BOTH
        .iter()
        .flat_map(|&scope| PAGE_SIZES.map(|limit| (scope, limit)))
        .collect();
    environment("A09_GENERATED_TITLE_LISTING");
    for _ in 0..WARMUPS {
        for &(scope, limit) in &shapes {
            generated_title_page(&api, &key, scope, limit).await;
        }
    }
    let mut samples = vec![Vec::new(); shapes.len()];
    for _ in 0..SAMPLES {
        for (times, &(scope, limit)) in samples.iter_mut().zip(&shapes) {
            times.push(generated_title_page(&api, &key, scope, limit).await);
        }
    }
    for (times, (scope, limit)) in samples.into_iter().zip(shapes) {
        println!(
            "A09_GENERATED_TITLE_LISTING {} limit {limit} {}",
            scope.name(),
            summary(times)
        );
    }
}

#[tokio::test]
#[ignore = "latency probe; nix build .#checks.x86_64-linux.integration.perf runs it"]
async fn single_object_conditional_read_and_write_latency() {
    let services = Services::dedicated().await;
    let (server, key) = baseline_server(&services).await;
    let api = server.api();
    let mut objects = [
        SingleObject::seed(&server, Scope::Personal, ObjectKey::new("APERF222")),
        SingleObject::seed(&server, Scope::PrivateGroup, ObjectKey::new("APERF223")),
    ];
    environment("A03_SINGLE_OBJECT");
    for _ in 0..WARMUPS {
        for object in &mut objects {
            object.get(&api, &key).await;
            object.patch(&api, &key).await;
        }
    }
    let mut reads = [Vec::new(), Vec::new()];
    let mut writes = [Vec::new(), Vec::new()];
    for _ in 0..SAMPLES {
        for ((object, read), write) in objects.iter_mut().zip(&mut reads).zip(&mut writes) {
            read.push(object.get(&api, &key).await);
            write.push(object.patch(&api, &key).await);
        }
    }
    for ((object, read), write) in objects.iter().zip(reads).zip(writes) {
        object.assert_stored(&server);
        let scope = object.scope().name();
        let version = object.version();
        println!(
            "A03_SINGLE_OBJECT {scope} get {} written_version {version}",
            summary(read)
        );
        println!(
            "A03_SINGLE_OBJECT {scope} patch {} written_version {version}",
            summary(write)
        );
    }
}

#[tokio::test]
#[ignore = "latency probe; nix build .#checks.x86_64-linux.integration.perf runs it"]
async fn bulk_settings_write_latency() {
    let services = Services::dedicated().await;
    let (server, key) = baseline_server(&services).await;
    let api = server.api();
    let mut libraries = Scope::BOTH.map(|scope| BulkSettings::seed(&server, scope));
    environment("A06_BULK_SETTINGS");
    for _ in 0..WARMUPS {
        for settings in &mut libraries {
            settings.post(&api, &key).await;
        }
    }
    let mut samples = [Vec::new(), Vec::new()];
    for _ in 0..SAMPLES {
        for (settings, times) in libraries.iter_mut().zip(&mut samples) {
            times.push(settings.post(&api, &key).await);
        }
    }
    for (settings, times) in libraries.iter().zip(samples) {
        settings.assert_stored(&server);
        println!(
            "A06_BULK_SETTINGS {} settings_per_request {} {} written_version {}",
            settings.scope().name(),
            SETTING_KEYS.len(),
            summary(times),
            settings.version()
        );
    }
}
