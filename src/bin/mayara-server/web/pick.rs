//! Which radar the emulator is, for the radar page: `--emulator-one-model`.

use axum::{
    Json, Router,
    body::Bytes,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use mayara::emulator_pick as pick;

use super::{Web, scenes::own_page};

pub fn routes(router: Router<Web>) -> Router<Web> {
    router.route("/emulator", get(read).post(write))
}

async fn read() -> Response {
    match pick::state() {
        Some(state) => Json(state).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

/// `{"model": "BR24"}` picks, with `"beside": "HALO20+"` another radar for a
/// second picture; `{"hold": "HALO20+"}` keeps one there, `{"hold": null}` lets it go;
/// `{"asNew": ["HALO20+", "4G"]}` forgets every setting of these radars, how they
/// are mounted included
async fn write(headers: HeaderMap, body: Bytes) -> Response {
    if !own_page(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Ok(asked) = serde_json::from_slice::<serde_json::Value>(&body) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if let Some(renew) = asked.get("asNew") {
        let names: Option<Vec<_>> = renew
            .as_array()
            .and_then(|names| names.iter().map(serde_json::Value::as_str).collect());
        return if names.is_some_and(|names| pick::renew(&names)) {
            read().await
        } else {
            StatusCode::BAD_REQUEST.into_response()
        };
    }
    let done = match (asked.get("model"), asked.get("hold")) {
        (Some(model), None) => {
            let beside = asked.get("beside").filter(|name| !name.is_null());
            // a second one that is no name is a mistake, not one radar
            beside.is_none_or(serde_json::Value::is_string)
                && model
                    .as_str()
                    .is_some_and(|name| pick::select(name, beside.and_then(|b| b.as_str())))
        }
        (None, Some(hold)) if hold.is_null() => pick::hold(None),
        (None, Some(hold)) => hold.as_str().is_some_and(|name| pick::hold(Some(name))),
        _ => false,
    };
    if done {
        read().await
    } else {
        StatusCode::BAD_REQUEST.into_response()
    }
}
