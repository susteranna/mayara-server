//! The ships an emulated HALO follows by itself (AutoTrack), for the radar page
//! and for a program that shows this radar to a plotter.

use axum::{
    Json, Router,
    body::Bytes,
    extract::Path,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use mayara::emulator_tracked::{self as tracked, Request};

use super::{Web, scenes::own_page};

pub fn routes(router: Router<Web>) -> Router<Web> {
    router.route("/emulator/tracked/{radar}", get(read).post(write))
}

async fn read(Path(radar): Path<String>) -> Response {
    match tracked::read(&radar) {
        Some(tracked) => Json(tracked).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

/// `{"stop": 3}`, a target's running number, or `{"watch": [450.0, 1.57]}`:
/// meters, and radians from the bow
fn request(body: &[u8]) -> Option<Request> {
    let asked: serde_json::Value = serde_json::from_slice(body).ok()?;
    if let Some(place) = asked.get("stop") {
        return Some(Request::Stop(u32::try_from(place.as_u64()?).ok()?));
    }
    match asked.get("watch")?.as_array()?.as_slice() {
        [distance, angle] => Some(Request::Watch(distance.as_f64()?, angle.as_f64()?)),
        _ => None,
    }
}

async fn write(Path(radar): Path<String>, headers: HeaderMap, body: Bytes) -> Response {
    if !own_page(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    match request(&body) {
        None => StatusCode::BAD_REQUEST.into_response(),
        Some(asked) if tracked::ask(&radar, asked) => StatusCode::NO_CONTENT.into_response(),
        Some(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_target_is_stopped_by_its_number_and_watched_at_a_place() {
        assert_eq!(request(br#"{"stop": 3}"#), Some(Request::Stop(3)));
        assert_eq!(
            request(br#"{"watch": [450, 1.5]}"#),
            Some(Request::Watch(450., 1.5))
        );
        for bad in [r#"{"stop": -1}"#, r#"{"watch": [450]}"#, "{}", "stop"] {
            assert_eq!(request(bad.as_bytes()), None, "{bad}");
        }
    }
}
