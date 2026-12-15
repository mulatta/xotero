use std::time::Duration;

use serde_json::{json, Value};

use crate::support::baseline::{
    baseline_server, filtered_books, note_title_page, seed_note_titles, BulkSettings, SingleObject,
    UploadSample, PAGE_SIZES, SETTING_KEYS, UPLOAD_SHAPES, WARMUPS,
};
use crate::support::fixtures::Scope;
use crate::support::ids::ObjectKey;
use crate::support::services::Services;

const SAMPLES: usize = 30;

fn environment(probe: &str) {
    environment_with(probe, WARMUPS, json!(SAMPLES));
}

fn environment_with(probe: &str, warmups: usize, samples: Value) {
    let load = std::fs::read_to_string("/proc/loadavg").unwrap_or_default();
    println!(
        "\n{probe}_ENV {}",
        json!({
            "cpu_count": std::thread::available_parallelism().map_or(0, |n| n.get()),
            "load_average": load.trim(),
            "build_id": std::env::var("XOTERO_BIN").unwrap_or_default(),
            "warmups": warmups,
            "samples": samples,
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

fn spread(name: &str, mut times: Vec<Duration>) -> String {
    times.sort_unstable();
    let ms = |time: Duration| format!("{:.3}", time.as_secs_f64() * 1000.0);
    format!(
        "{name}_min_ms {} {name}_median_ms {} {name}_max_ms {}",
        ms(times[0]),
        ms(times[times.len() / 2]),
        ms(times[times.len() - 1]),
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

#[tokio::test]
#[ignore = "latency probe; nix build .#checks.x86_64-linux.integration.perf runs it"]
async fn note_title_listing_latency() {
    let services = Services::dedicated().await;
    let (server, key) = baseline_server(&services).await;
    seed_note_titles(&server);
    let api = server.api();
    let shapes: Vec<(Scope, usize)> = Scope::BOTH
        .iter()
        .flat_map(|&scope| PAGE_SIZES.map(|limit| (scope, limit)))
        .collect();
    environment("A09_NOTE_TITLE_LISTING");
    for _ in 0..WARMUPS {
        for &(scope, limit) in &shapes {
            note_title_page(&api, &key, scope, limit).await;
        }
    }
    let mut samples = vec![Vec::new(); shapes.len()];
    for _ in 0..SAMPLES {
        for (times, &(scope, limit)) in samples.iter_mut().zip(&shapes) {
            times.push(note_title_page(&api, &key, scope, limit).await);
        }
    }
    for (times, (scope, limit)) in samples.into_iter().zip(shapes) {
        println!(
            "A09_NOTE_TITLE_LISTING {} limit {limit} {}",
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

#[tokio::test]
#[ignore = "latency probe; nix build .#checks.x86_64-linux.integration.perf runs it"]
async fn file_upload_latency() {
    let services = Services::dedicated().await;
    let (server, key) = baseline_server(&services).await;
    let api = server.api();
    environment_with(
        "FILE_UPLOAD",
        1,
        UPLOAD_SHAPES
            .iter()
            .map(|&(size, samples)| (size.to_string(), json!(samples)))
            .collect(),
    );
    for (shape, &(size, samples)) in UPLOAD_SHAPES.iter().enumerate() {
        let items: Vec<ObjectKey> = (0..=samples)
            .map(|sample| UploadSample::item(shape, sample))
            .collect();
        UploadSample::create(&server, &api, &key, &items).await;
        let mut times = (Vec::new(), Vec::new(), Vec::new());
        for sample in 0..=samples {
            let upload = UploadSample::new(shape, sample, size);
            let measured = upload.upload(&server, &api, &key).await;
            if sample > 0 {
                times.0.push(measured.authorize);
                times.1.push(measured.post);
                times.2.push(measured.register);
            }
        }
        println!(
            "FILE_UPLOAD personal size_bytes {size} samples {samples} {} {} {}",
            spread("authorize", times.0),
            spread("post", times.1),
            spread("register", times.2),
        );
    }
}
