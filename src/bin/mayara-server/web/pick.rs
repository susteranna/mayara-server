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

/// `{"model": "BR24"}` picks, `{"hold": "HALO20+"}` keeps one there, `{"hold": null}` lets it go
async fn write(headers: HeaderMap, body: Bytes) -> Response {
    if !own_page(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Ok(asked) = serde_json::from_slice::<serde_json::Value>(&body) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let done = match (asked.get("model"), asked.get("hold")) {
        (Some(model), None) => model.as_str().is_some_and(pick::select),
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
