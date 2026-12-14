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

const FEED: &str = "127.0.0.1:3042";
/// Far more than a choice of scenarios
const MOST: usize = 4096;

pub fn routes(router: Router<Web>) -> Router<Web> {
    router.route("/scenes", get(read).post(write))
}

async fn read(State(web): State<Web>) -> Response {
    if !web.args.emulator {
        return StatusCode::NOT_FOUND.into_response();
    }
    answer("GET /scenes", &[]).await
}

async fn write(State(web): State<Web>, headers: HeaderMap, body: Bytes) -> Response {
    if !web.args.emulator {
        return StatusCode::NOT_FOUND.into_response();
    }
    if !own_page(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if body.len() > MOST {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    answer("POST /scenes", &body).await
}

/// A page of another site must not change anything: a browser names the page's
/// origin, which must be this server
fn own_page(headers: &HeaderMap) -> bool {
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
    let mut stream = TcpStream::connect(FEED).await?;
    let head = format!(
        "{what} HTTP/1.1\r\nHost: {FEED}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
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
