// Copyright 2025 Everyside Innovations, LLC
// SPDX-License-Identifier: Apache-2.0

//! Administrative route tests
//!
//! `GET /stats` and `GET /admin/events` say who is connected, which
//! documents each connection has open and at what access, and what it has
//! been doing. They answer the bearer of `AUTHORITY_SECRET` and nobody
//! else, and to anybody else they are not there: `404`, exactly as a path
//! the server never had, so a refusal advertises nothing. With no secret
//! configured there is nobody to answer and they are off.

use super::{init_test_logging, test_server::TestServer};
use axum::http::StatusCode;
use std::sync::Arc;
use std::time::Duration;
use swirldb_server::admin::MAXIMUM_EVENT_STREAMS;
use swirldb_server::authority::OpenToAll;

const SECRET: &str = "s3cret";

async fn server_with_secret() -> TestServer {
    TestServer::start_with_authority_and_secret(Arc::new(OpenToAll), SECRET)
        .await
        .unwrap()
}

/// `GET path`, with `bearer` if there is one. The response is handed back
/// unread, since an event stream never ends.
async fn get(server: &TestServer, path: &str, bearer: Option<&str>) -> reqwest::Response {
    let request = reqwest::Client::new().get(format!("{}{}", server.http_url(), path));
    let request = match bearer {
        Some(bearer) => request.bearer_auth(bearer),
        None => request,
    };
    request.send().await.unwrap()
}

async fn status(server: &TestServer, path: &str, bearer: Option<&str>) -> StatusCode {
    StatusCode::from_u16(get(server, path, bearer).await.status().as_u16()).unwrap()
}

#[tokio::test]
async fn stats_and_events_are_not_there_without_the_secret() {
    init_test_logging();
    let server = server_with_secret().await;

    for path in ["/stats", "/admin/events"] {
        assert_eq!(
            status(&server, path, None).await,
            StatusCode::NOT_FOUND,
            "{path} with no credential"
        );
        assert_eq!(
            status(&server, path, Some("wrong")).await,
            StatusCode::NOT_FOUND,
            "{path} with the wrong credential"
        );
        // A query string is not a credential: it would be in every log.
        assert_eq!(
            status(&server, &format!("{path}?token={SECRET}"), None).await,
            StatusCode::NOT_FOUND,
            "{path} with the secret in the query"
        );
    }

    server.shutdown().await.unwrap();
}

#[tokio::test]
async fn stats_and_events_answer_the_secret() {
    init_test_logging();
    let server = server_with_secret().await;

    let stats = get(&server, "/stats", Some(SECRET)).await;
    assert_eq!(stats.status().as_u16(), 200);
    let stats: serde_json::Value = stats.json().await.unwrap();
    assert_eq!(stats["active_connections"], serde_json::json!(0));
    assert!(stats["total_changes"].is_u64(), "{stats}");

    let mut events = get(&server, "/admin/events", Some(SECRET)).await;
    assert_eq!(events.status().as_u16(), 200);
    let first = tokio::time::timeout(Duration::from_secs(2), events.chunk())
        .await
        .expect("the first event arrives in time")
        .unwrap()
        .expect("the stream is open");
    let first = String::from_utf8(first.to_vec()).unwrap();
    assert!(first.starts_with("data:"), "{first}");
    assert!(first.contains("\"connections\""), "{first}");

    server.shutdown().await.unwrap();
}

#[tokio::test]
async fn with_no_secret_configured_stats_and_events_are_off() {
    init_test_logging();
    let server = TestServer::start().await.unwrap();

    for path in ["/stats", "/admin/events"] {
        assert_eq!(
            status(&server, path, None).await,
            StatusCode::NOT_FOUND,
            "{path} with no credential"
        );
        assert_eq!(
            status(&server, path, Some(SECRET)).await,
            StatusCode::NOT_FOUND,
            "{path} with a credential nobody configured"
        );
        assert_eq!(
            status(&server, path, Some("")).await,
            StatusCode::NOT_FOUND,
            "{path} with an empty credential"
        );
    }

    server.shutdown().await.unwrap();
}

#[tokio::test]
async fn a_refusal_reads_the_same_as_a_path_the_server_never_had() {
    init_test_logging();
    let server = server_with_secret().await;

    let never_there = get(&server, "/admin/nothing-here", None).await;
    assert_eq!(never_there.status().as_u16(), 404);
    let never_there_headers = header_names(&never_there);
    let never_there_body = never_there.text().await.unwrap();

    // The wrong method is refused before it is called the wrong method.
    let wrong_method = reqwest::Client::new()
        .post(format!("{}/stats", server.http_url()))
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_method.status().as_u16(), 404);

    for path in ["/stats", "/admin/events", "/admin/revoke"] {
        let refused = get(&server, path, Some("wrong")).await;
        assert_eq!(refused.status().as_u16(), 404, "{path}");
        assert_eq!(header_names(&refused), never_there_headers, "{path}");
        assert_eq!(refused.text().await.unwrap(), never_there_body, "{path}");
    }

    server.shutdown().await.unwrap();
}

/// The names of a response's headers, sorted, less the date.
fn header_names(response: &reqwest::Response) -> Vec<String> {
    let mut names: Vec<String> = response
        .headers()
        .keys()
        .map(|name| name.as_str().to_string())
        .filter(|name| name != "date")
        .collect();
    names.sort();
    names
}

#[tokio::test]
async fn only_so_many_event_streams_are_held_open_at_once() {
    init_test_logging();
    let server = server_with_secret().await;

    let mut held = Vec::new();
    for _ in 0..MAXIMUM_EVENT_STREAMS {
        let stream = get(&server, "/admin/events", Some(SECRET)).await;
        assert_eq!(stream.status().as_u16(), 200);
        held.push(stream);
    }

    // One more is told to come back, and takes nothing from the others.
    assert_eq!(
        status(&server, "/admin/events", Some(SECRET)).await,
        StatusCode::SERVICE_UNAVAILABLE
    );
    // The cap is no way around the gate: without the secret it is still 404.
    assert_eq!(
        status(&server, "/admin/events", None).await,
        StatusCode::NOT_FOUND
    );
    // And it is the streams that are counted, not the administrative routes.
    assert_eq!(
        status(&server, "/stats", Some(SECRET)).await,
        StatusCode::OK
    );

    // A listener that goes away gives its place back.
    held.pop();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let again = get(&server, "/admin/events", Some(SECRET)).await;
        if again.status().as_u16() == 200 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the place of a stream that closed was never given back"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    server.shutdown().await.unwrap();
}
