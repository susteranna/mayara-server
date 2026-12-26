//! The training scenarios of the emulator are held by another program on this
//! machine (scenes on 127.0.0.1:3042, itself closed to the network). The radar
//! page asks here, so that it works from a tablet as well.

use std::time::Duration;

use axum::{
    Router,
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};

use super::Web;

/// Where the holder listens; `MAYARA_SCENES_PORT` gives a second mayara beside a
/// running one a holder of its own
fn feed() -> String {
    let port = std::env::var("MAYARA_SCENES_PORT")
        .ok()
        .and_then(|port| port.parse::<u16>().ok());
    format!("127.0.0.1:{}", port.unwrap_or(3042))
}
/// Far more than a choice of scenarios
const MOST: usize = 4096;

/// The scenarios are the emulator's. A mayara that only reads a simulated radar (the radar simulator's core, whose picture it shows) may serve
/// them too when started with `MAYARA_SCENES=1`; a mayara on a real radar never does.
fn served(emulator: bool) -> bool {
    served_with(emulator, std::env::var_os("MAYARA_SCENES").as_deref())
}

fn served_with(emulator: bool, setting: Option<&std::ffi::OsStr>) -> bool {
    emulator || setting.is_some_and(|v| v == "1")
}

pub fn routes(router: Router<Web>) -> Router<Web> {
    router.route("/scenes", get(read).post(write))
}

async fn read(State(web): State<Web>) -> Response {
    if !served(web.args.emulator) {
        return StatusCode::NOT_FOUND.into_response();
    }
    answer("GET /scenes", &[]).await
}

async fn write(State(web): State<Web>, headers: HeaderMap, body: Bytes) -> Response {
    if !served(web.args.emulator) {
        return StatusCode::NOT_FOUND.into_response();
    }
    if !own_page(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if body.len() > MOST {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    match tokio::time::timeout(Duration::from_secs(3), ask("POST /scenes", &body)).await {
        Ok(Ok(json)) => {
            // the boats of another choice must not stay on the picture: the
            // emulator's come again within a second
            if web.args.emulator
                && accepted(&json)
                && let Some(store) = mayara::navdata::get_ais_store()
            {
                let wanted: Option<serde_json::Value> = serde_json::from_slice(&body).ok();
                if other_boats(wanted.as_ref()) {
                    // "No scenario" goes back to the water underneath
                    store.forget(wanted.is_none_or(|w| w["own"] != 0));
                }
            }
            ([(header::CONTENT_TYPE, "application/json")], json).into_response()
        }
        _ => StatusCode::BAD_GATEWAY.into_response(),
    }
}

/// Whether a choice brings other boats: one that only says how the echoes look,
/// or names the step of a training programme, does not
fn other_boats(wanted: Option<&serde_json::Value>) -> bool {
    wanted.is_none_or(|w| {
        w.get("own").is_some() || (w.get("natural").is_none() && w.get("programme").is_none())
    })
}

/// The holder of the scenarios may want a choice confirmed first: then nothing
/// has changed yet
fn accepted(answer: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(answer).map_or(true, |a| a["confirmNeeded"] != true)
}

/// A page of another site must not change anything: a browser names the page's
/// origin, which must be this server
pub(super) fn own_page(headers: &HeaderMap) -> bool {
    let text = |name| headers.get(name).and_then(|v| v.to_str().ok());
    match (text(header::ORIGIN), text(header::HOST)) {
        (None, _) => true,
        (Some(origin), Some(host)) => origin.split_once("://").is_some_and(|(_, at)| at == host),
        (Some(_), None) => false,
    }
}

async fn answer(what: &str, body: &[u8]) -> Response {
    let asked = tokio::time::timeout(Duration::from_secs(3), ask(what, body)).await;
    match asked {
        Ok(Ok(json)) => ([(header::CONTENT_TYPE, "application/json")], json).into_response(),
        // the other program is not running
        _ => StatusCode::BAD_GATEWAY.into_response(),
    }
}

async fn ask(what: &str, body: &[u8]) -> std::io::Result<String> {
    let feed = feed();
    let mut stream = TcpStream::connect(&feed).await?;
    let head = format!(
        "{what} HTTP/1.1\r\nHost: {feed}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body).await?;
    let mut reply = String::new();
    stream.read_to_string(&mut reply).await?;
    match reply.split_once("\r\n\r\n") {
        Some((head, json)) if head.starts_with("HTTP/1.1 200 ") => Ok(json.to_string()),
        _ => Err(std::io::Error::other("no scenarios in the answer")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_choice_still_to_confirm_changes_nothing() {
        assert!(accepted(r#"{"own":1,"on":[]}"#));
        assert!(!accepted(r#"{"own":0,"on":[],"confirmNeeded":true}"#));
    }

    #[test]
    fn another_look_of_the_echoes_keeps_the_boats() {
        let of = |text: &str| other_boats(serde_json::from_str(text).ok().as_ref());
        assert!(!of(r#"{"natural": false}"#));
        assert!(!of(
            r#"{"programme": {"name": "Coast line", "seconds": 40}}"#
        ));
        assert!(of(r#"{"natural": false, "own": 0, "on": []}"#));
        assert!(of(r#"{"own": 2, "on": [2]}"#) && of("not json"));
    }

    #[test]
    fn a_reader_serves_the_scenes_only_when_asked_to() {
        use std::ffi::OsStr;
        assert!(served_with(true, None), "the emulator always does");
        assert!(
            !served_with(false, None),
            "a mayara on a real radar does not"
        );
        assert!(!served_with(false, Some(OsStr::new("0"))));
        assert!(!served_with(false, Some(OsStr::new(""))));
        assert!(served_with(false, Some(OsStr::new("1"))));
    }

    #[test]
    fn only_this_servers_own_page_may_change_the_choice() {
        let asked = |origin: Option<&str>| {
            let mut headers = HeaderMap::new();
            headers.insert(header::HOST, "192.168.1.2:6502".parse().unwrap());
            if let Some(o) = origin {
                headers.insert(header::ORIGIN, o.parse().unwrap());
            }
            own_page(&headers)
        };
        assert!(asked(None));
        assert!(asked(Some("http://192.168.1.2:6502")));
        assert!(!asked(Some("http://example.org")));
        assert!(!asked(Some("null")));
    }
}
