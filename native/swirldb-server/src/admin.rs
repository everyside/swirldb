// Copyright 2025 Everyside Innovations, LLC
// SPDX-License-Identifier: Apache-2.0

//! Administrative endpoints: orders from the application that owns
//! membership, given to the server that enforces it.
//!
//! The authority answers the server's questions once, at open, and the
//! server holds a connection to that answer for as long as the document is
//! open — so removing somebody from a team never closed a document they
//! already had open, and the ten seconds the answer is cached only decided
//! how soon a *reopen* would be refused. `POST /admin/revoke` is the other
//! direction of that seam: the application says a subject's access ended,
//! and the server closes what the subject holds now.
//!
//! Every request proves itself with `AUTHORITY_SECRET` as a bearer — the
//! secret the server presents to the authority, so the application that
//! answers the server is the one that may order it. With no secret
//! configured the endpoints are closed rather than open: an order anyone can
//! give is not an order.
//!
//! `GET /stats` and `GET /admin/events` are here for the same reason turned
//! around: they say who is connected, which documents each connection has
//! open — and a document id may carry an id the application keeps private —
//! at what access, and what it has been doing. That is the application's to
//! read and nobody else's.
//!
//! The proof is asked for once, in front of every route this module has, so
//! a route added here cannot be left out of it. A request without it is
//! answered `404`, exactly as a path the server never had: `401` would say
//! there is something here and what to bring. The bearer travels in the
//! header and never in the query, because a query is written to every log
//! between the caller and here.

use crate::state::{Revoked, ServerState};
use axum::{
    extract::{Request, State},
    http::{header::AUTHORIZATION, HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{get, post},
    Json, Router,
};
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Semaphore;
use tower::Layer;

/// How many `GET /admin/events` streams are held open at once. Each one
/// reads every connection every two seconds for as long as its caller
/// listens, so a caller that reconnects without closing would otherwise
/// cost the server a little more each time, without end.
pub const MAXIMUM_EVENT_STREAMS: usize = 4;

/// The administrative routes, to be merged into the server's router, every
/// one of them behind [`admit`]. `state` is where the secret is read from,
/// so it is the state as the server will run with it: a secret given to it
/// afterward is not one these routes know.
pub fn router(state: &ServerState) -> Router<ServerState> {
    let event_streams = Arc::new(Semaphore::new(MAXIMUM_EVENT_STREAMS));
    let routes = Router::new()
        .route("/stats", get(stats))
        .route(
            "/admin/events",
            get(move |State(state): State<ServerState>| events(state, event_streams.clone())),
        )
        .route("/admin/revoke", post(revoke))
        .with_state(state.clone());
    // The proof is asked for outside the router, not as a layer within it: a
    // layer runs where the method is looked at, and the wrong method on a
    // route that is here would be answered with an `Allow` header saying so.
    // Out here a request is refused before anything knows where it was going.
    let gated = middleware::from_fn_with_state(state.clone(), admit).layer(routes);
    // Everything under `/admin/`, so a route added above is behind the proof
    // without being named again here.
    Router::new()
        .route_service("/stats", gated.clone())
        .route_service("/admin/*route", gated)
}

/// Lets a request through to an administrative route when it bears the
/// secret, and otherwise answers as if there were no such route. With no
/// secret configured nothing is let through.
async fn admit(State(state): State<ServerState>, request: Request, next: Next) -> Response {
    let presented = bearer(request.headers());
    let admitted = match (state.admin_secret(), presented) {
        (Some(required), Some(presented)) => same_secret(presented, required),
        _ => false,
    };
    if admitted {
        return next.run(request).await;
    }
    // Said quietly unless a credential was tried: the internet asks for
    // `/stats` all day, and a wrong secret is an application misconfigured.
    if presented.is_some() && state.admin_secret().is_some() {
        tracing::warn!(
            "{} {} bore a bearer that is not AUTHORITY_SECRET; answered 404",
            request.method(),
            request.uri().path()
        );
    } else {
        tracing::debug!(
            "{} {} answered 404: no AUTHORITY_SECRET presented, or none configured",
            request.method(),
            request.uri().path()
        );
    }
    StatusCode::NOT_FOUND.into_response()
}

/// What `POST /admin/revoke` takes: the subject — the `id` of the actor
/// the authority's `whoami` named, never a client id — and the document to
/// close on it, or `null` for every document the subject has open.
#[derive(Debug, serde::Deserialize)]
pub struct RevokeRequest {
    pub subject: String,
    #[serde(default)]
    pub document: Option<String>,
}

/// What it answers: every document closed, by client id. Empty when the
/// subject held nothing, which is not an error — the cache is cleared
/// either way.
#[derive(Debug, serde::Serialize)]
pub struct RevokeResponse {
    pub closed: Vec<Revoked>,
}

/// The bearer token on a request, if any.
fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|token| !token.is_empty())
}

/// Equal without saying, by how long it takes, where they differ.
fn same_secret(presented: &str, required: &str) -> bool {
    let presented = presented.as_bytes();
    let required = required.as_bytes();
    let mut difference = presented.len() ^ required.len();
    for (a, b) in presented.iter().zip(required.iter().cycle()) {
        difference |= usize::from(a ^ b);
    }
    difference == 0
}

/// `GET /stats`: what the server counts about itself.
async fn stats(State(state): State<ServerState>) -> Response {
    Json(state.get_stats().await).into_response()
}

/// `GET /admin/events`: the counts, every connection with the documents it
/// has open, every subscription and the recent activity, again every two
/// seconds for as long as the caller listens. At most
/// [`MAXIMUM_EVENT_STREAMS`] at once; the next caller is told `503` and
/// takes nothing from the ones listening.
async fn events(state: ServerState, event_streams: Arc<Semaphore>) -> Response {
    let Ok(place) = event_streams.try_acquire_owned() else {
        tracing::warn!(
            "GET /admin/events refused: {} streams are already open",
            MAXIMUM_EVENT_STREAMS
        );
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            "every event stream is taken; close one and ask again",
        )
            .into_response();
    };
    let stream = async_stream::stream! {
        // Held for as long as the stream is, and given back when the caller
        // goes away and the stream is dropped.
        let _place = place;
        let mut ticker = tokio::time::interval(Duration::from_secs(2));
        loop {
            ticker.tick().await;

            let payload = serde_json::json!({
                "stats": state.get_stats().await,
                "connections": state.get_connections().await,
                "subscriptions": state.get_subscriptions().await,
                "activity": state.get_activity().await,
            });

            yield Ok::<_, Infallible>(Event::default().data(payload.to_string()));
        }
    };

    Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response()
}

async fn revoke(State(state): State<ServerState>, Json(request): Json<RevokeRequest>) -> Response {
    if request.subject.is_empty() {
        return (StatusCode::BAD_REQUEST, "subject must not be empty").into_response();
    }
    let closed = state
        .revoke(&request.subject, request.document.as_deref())
        .await;
    Json(RevokeResponse { closed }).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_compare_whole() {
        assert!(same_secret("s3cret", "s3cret"));
        assert!(!same_secret("s3cret", "s3cre"));
        assert!(!same_secret("s3cre", "s3cret"));
        assert!(!same_secret("", "s3cret"));
        assert!(!same_secret("s3cret", ""));
        assert!(!same_secret("s3crEt", "s3cret"));
    }

    #[test]
    fn the_bearer_is_read_from_the_header() {
        let mut headers = HeaderMap::new();
        assert_eq!(bearer(&headers), None);
        headers.insert(AUTHORIZATION, "Bearer  s3cret ".parse().unwrap());
        assert_eq!(bearer(&headers), Some("s3cret"));
        headers.insert(AUTHORIZATION, "Basic abc".parse().unwrap());
        assert_eq!(bearer(&headers), None);
        headers.insert(AUTHORIZATION, "Bearer ".parse().unwrap());
        assert_eq!(bearer(&headers), None);
    }
}
