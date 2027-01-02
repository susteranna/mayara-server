//! The training scenarios of the emulator are held by another program on this
//! machine (scenes on 127.0.0.1:3042, itself closed to the network). The radar
//! page asks here, so that it works from a tablet as well.

use portable_atomic::AtomicU64;
use std::{io::ErrorKind, sync::atomic::Ordering, time::Duration};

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

use mayara::radar::{
    SharedRadars,
    settings::{ControlId, ControlValue},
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
/// How many scenarios the holder had started when last asked, plus one; 0 before
/// the first answer
static STARTS: AtomicU64 = AtomicU64::new(0);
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
    match tokio::time::timeout(Duration::from_secs(3), ask("GET /scenes", &[])).await {
        Ok(Ok(json)) => {
            let told = serde_json::from_str(&json).unwrap_or_default();
            // chosen beside this page, by the holder's own user
            if web.args.emulator && started_since(&STARTS, &told) {
                clean(&web.radars, told["own"] != 0);
            }
            ([(header::CONTENT_TYPE, "application/json")], json).into_response()
        }
        // the other program is not running
        _ => StatusCode::BAD_GATEWAY.into_response(),
    }
}

/// How long the picture of the scenario before may still come in: the holder
/// tells its boats once a second, and a turn of the antenna takes up to three
const LAST_OF_IT: Duration = Duration::from_secs(4);

/// Nothing of the scenario before stays: its vessels, tracked targets and trails
fn clean(radars: &SharedRadars, others_too: bool) {
    if let Some(store) = mayara::navdata::get_ais_store() {
        store.forget(others_too);
    }
    clear_radars(radars);
    let radars = radars.clone();
    tokio::spawn(async move {
        tokio::time::sleep(LAST_OF_IT).await;
        clear_radars(&radars);
    });
}

fn clear_radars(radars: &SharedRadars) {
    for radar in radars.get_active() {
        for id in [ControlId::ClearTargets, ControlId::ClearTrails] {
            let Ok(asked) = serde_json::from_value(serde_json::json!({ "value": 1 })) else {
                continue;
            };
            let press = ControlValue::from_request(id, asked);
            // a radar without tracking has no such button
            let (reply, _) = tokio::sync::mpsc::channel(1);
            if let Err(e) = radar.controls.process_client_request(press, reply) {
                log::debug!("{}: {id} after another scenario: {e}", radar.key());
            }
        }
    }
}

/// Whether the holder started a scenario since it was last asked. A holder that
/// does not count them never did, as far as is known
fn started_since(seen: &AtomicU64, told: &serde_json::Value) -> bool {
    let Some(starts) = told["starts"].as_u64() else {
        return false;
    };
    let before = seen.swap(starts.saturating_add(1), Ordering::Relaxed);
    before != 0 && before != starts.saturating_add(1)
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
            started_since(&STARTS, &serde_json::from_str(&json).unwrap_or_default());
            // the boats of another choice must not stay on the picture: the
            // emulator's come again within a second
            if web.args.emulator && accepted(&json) {
                let wanted: Option<serde_json::Value> = serde_json::from_slice(&body).ok();
                if other_boats(wanted.as_ref()) {
                    // "No scenario" goes back to the water underneath
                    clean(&web.radars, wanted.is_none_or(|w| w["own"] != 0));
                }
            }
            ([(header::CONTENT_TYPE, "application/json")], json).into_response()
        }
        // the holder lets this page look only
        Ok(Err(e)) if e.kind() == ErrorKind::PermissionDenied => {
            StatusCode::FORBIDDEN.into_response()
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
        Some((head, _)) if head.starts_with("HTTP/1.1 403 ") => {
            Err(ErrorKind::PermissionDenied.into())
        }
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
    fn a_scenario_started_elsewhere_is_noticed_once() {
        let seen = AtomicU64::new(0);
        let told = |starts: u64| serde_json::json!({ "starts": starts });
        assert!(!started_since(&seen, &told(0)), "the first answer");
        assert!(!started_since(&seen, &told(0)));
        assert!(started_since(&seen, &told(1)));
        assert!(!started_since(&seen, &told(1)));
        assert!(started_since(&seen, &told(0)), "the holder is a new one");
        assert!(!started_since(&seen, &serde_json::json!({ "own": 1 })));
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
