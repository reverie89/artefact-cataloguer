//! Provider request pacing and bounded retry, shared by chat/vision and
//! embedding calls.
//!
//! Two layers: an optional per-provider requests-per-minute gate spaces request
//! starts so the limit is rarely hit, and a bounded retry absorbs the 429/5xx
//! replies that still slip through. Retry waits use `Retry-After` when the
//! reply carries a parseable one and exponential backoff otherwise — nothing
//! depends on the provider's error body.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use reqwest::StatusCode;

/// Total attempts per call, the first included.
const MAX_ATTEMPTS: u32 = 6;
/// First backoff wait; doubles per attempt up to [`BACKOFF_CAP`].
const BACKOFF_BASE: Duration = Duration::from_secs(5);
const BACKOFF_CAP: Duration = Duration::from_secs(60);
/// A `Retry-After` beyond this is not waited out: the reply is returned.
const MAX_HINT: Duration = Duration::from_secs(120);
/// Granularity at which waits notice a cancel request.
const CANCEL_POLL: Duration = Duration::from_millis(250);

/// A finished HTTP exchange; any status, retries already spent.
pub(crate) struct Reply {
    pub status: StatusCode,
    pub text: String,
}

/// Why no [`Reply`] came back.
#[derive(Debug, PartialEq)]
pub(crate) enum SendError {
    /// The cancel flag was raised while waiting or between attempts.
    Cancelled,
    /// The request never produced a response (connect, TLS, timeout…).
    Transport(String),
    /// A response arrived but its body could not be read.
    Body(String),
}

/// One retry wait about to start, for progress surfaces.
pub(crate) struct Wait {
    pub secs: u64,
}

/// How one call is paced and retried.
pub(crate) struct Pacing<'a> {
    /// Gate key: calls sharing a scope share one requests-per-minute budget.
    pub scope: String,
    /// Requests per minute; 0 = unpaced.
    pub rpm: u32,
    /// Retry a timed-out request. Only for idempotent, short calls — a chat
    /// timeout may still be running provider-side.
    pub retry_timeouts: bool,
    pub cancel: Option<&'a AtomicBool>,
    pub on_wait: Option<&'a (dyn Fn(Wait) + Send + Sync)>,
}

impl<'a> Pacing<'a> {
    pub fn new(base_url: &str, api_key: &str, rpm: u32) -> Self {
        Self {
            scope: scope_key(base_url, api_key),
            rpm,
            retry_timeouts: false,
            cancel: None,
            on_wait: None,
        }
    }
}

/// Gate key for a provider: its endpoint plus a digest of the key, because
/// limits are enforced per key. The key itself is never stored.
pub(crate) fn scope_key(base_url: &str, api_key: &str) -> String {
    let digest = blake3::hash(api_key.as_bytes()).to_hex();
    format!("{base_url}|{}", &digest[..8])
}

fn retryable_status(status: u16) -> bool {
    matches!(status, 429 | 502 | 503 | 504)
}

/// `Retry-After` as delay-seconds (integer or decimal). The HTTP-date form and
/// anything else unparseable read as absent, which falls back to backoff.
fn parse_retry_after(value: &str) -> Option<Duration> {
    let secs: f64 = value.trim().parse().ok()?;
    (secs.is_finite() && secs >= 0.0).then(|| Duration::from_secs_f64(secs))
}

/// Exponential backoff for the wait after failed attempt `attempt` (1-based).
fn backoff(attempt: u32) -> Duration {
    let shift = attempt.saturating_sub(1).min(8);
    (BACKOFF_BASE * 2u32.pow(shift)).min(BACKOFF_CAP)
}

/// Wait before the next attempt, or `None` to hand the reply back: not a
/// retryable status, attempts spent, or a `Retry-After` too long to wait out.
fn next_wait(status: u16, retry_after: Option<Duration>, attempt: u32) -> Option<Duration> {
    if attempt >= MAX_ATTEMPTS || !retryable_status(status) {
        return None;
    }
    match retry_after {
        Some(hint) if hint > MAX_HINT => None,
        Some(hint) => Some(hint.max(Duration::from_secs(1))),
        None => Some(backoff(attempt)),
    }
}

/// Up to +20% on a wait so concurrent callers do not retry in lockstep.
fn jittered(wait: Duration) -> Duration {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.subsec_nanos());
    wait + wait.mul_f64(f64::from(nanos % 1000) / 5000.0)
}

/// Claim the next request slot on a gate. `next_free` is the earliest start the
/// gate still has open; returns `(slot, new next_free)`.
fn reserve_slot(
    next_free: Option<Instant>,
    now: Instant,
    interval: Duration,
) -> (Instant, Instant) {
    let slot = next_free.map_or(now, |t| t.max(now));
    (slot, slot + interval)
}

fn gates() -> &'static Mutex<HashMap<String, Instant>> {
    static GATES: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    GATES.get_or_init(Default::default)
}

async fn sleep_checked(total: Duration, cancel: Option<&AtomicBool>) -> Result<(), SendError> {
    let end = Instant::now() + total;
    loop {
        if cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
            return Err(SendError::Cancelled);
        }
        let left = end.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Ok(());
        }
        tokio::time::sleep(left.min(CANCEL_POLL)).await;
    }
}

/// Wait for this call's slot on its scope's gate (no-op when unpaced).
async fn pace(pacing: &Pacing<'_>) -> Result<(), SendError> {
    if pacing.rpm == 0 {
        return Ok(());
    }
    let interval = Duration::from_secs(60) / pacing.rpm;
    let slot = {
        let mut map = gates().lock().unwrap_or_else(|p| p.into_inner());
        let (slot, next) = reserve_slot(map.get(&pacing.scope).copied(), Instant::now(), interval);
        map.insert(pacing.scope.clone(), next);
        slot
    };
    sleep_checked(
        slot.saturating_duration_since(Instant::now()),
        pacing.cancel,
    )
    .await
}

/// Send a request built by `build` (called once per attempt so bodies like
/// multipart forms can be rebuilt), paced and retried per `pacing`. A reply with
/// any status is returned once retries are spent or the status is not
/// retryable; the caller judges success.
pub(crate) async fn send_with_retry<F>(pacing: &Pacing<'_>, build: F) -> Result<Reply, SendError>
where
    F: Fn() -> Result<reqwest::RequestBuilder, String>,
{
    let mut attempt = 1;
    loop {
        pace(pacing).await?;
        let wait = match build().map_err(SendError::Transport)?.send().await {
            Ok(resp) => {
                let status = resp.status();
                let hint = resp
                    .headers()
                    .get(reqwest::header::RETRY_AFTER)
                    .and_then(|v| v.to_str().ok())
                    .and_then(parse_retry_after);
                match next_wait(status.as_u16(), hint, attempt) {
                    Some(wait) => wait,
                    None => {
                        let text = resp
                            .text()
                            .await
                            .map_err(|e| SendError::Body(e.to_string()))?;
                        return Ok(Reply { status, text });
                    }
                }
            }
            Err(e)
                if attempt < MAX_ATTEMPTS
                    && (e.is_connect() || (pacing.retry_timeouts && e.is_timeout())) =>
            {
                backoff(attempt)
            }
            Err(e) => return Err(SendError::Transport(e.to_string())),
        };
        let wait = jittered(wait);
        if let Some(on_wait) = pacing.on_wait {
            on_wait(Wait {
                secs: wait.as_secs().max(1),
            });
        }
        sleep_checked(wait, pacing.cancel).await?;
        attempt += 1;
    }
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Arc;

    use super::*;

    #[test]
    fn retry_after_reads_seconds_and_ignores_everything_else() {
        assert_eq!(parse_retry_after("7"), Some(Duration::from_secs(7)));
        assert_eq!(
            parse_retry_after(" 1.5 "),
            Some(Duration::from_millis(1500))
        );
        assert_eq!(parse_retry_after("Wed, 21 Oct 2026 07:28:00 GMT"), None);
        assert_eq!(parse_retry_after("-3"), None);
        assert_eq!(parse_retry_after(""), None);
    }

    #[test]
    fn backoff_doubles_to_the_cap() {
        let secs: Vec<u64> = (1..=6).map(|a| backoff(a).as_secs()).collect();
        assert_eq!(secs, [5, 10, 20, 40, 60, 60]);
    }

    #[test]
    fn only_throttle_and_gateway_statuses_retry() {
        for s in [429, 502, 503, 504] {
            assert!(next_wait(s, None, 1).is_some(), "{s}");
        }
        for s in [200, 400, 401, 404, 422, 500] {
            assert!(next_wait(s, None, 1).is_none(), "{s}");
        }
    }

    #[test]
    fn wait_prefers_a_usable_hint_and_falls_back_to_backoff() {
        assert_eq!(
            next_wait(429, Some(Duration::from_secs(9)), 1),
            Some(Duration::from_secs(9))
        );
        assert_eq!(
            next_wait(429, Some(Duration::ZERO), 1),
            Some(Duration::from_secs(1))
        );
        assert_eq!(next_wait(429, None, 2), Some(Duration::from_secs(10)));
        assert_eq!(next_wait(429, Some(Duration::from_secs(3600)), 1), None);
        assert_eq!(next_wait(429, None, MAX_ATTEMPTS), None);
    }

    #[test]
    fn jitter_only_lengthens_within_twenty_percent() {
        let w = Duration::from_secs(10);
        let j = jittered(w);
        assert!(j >= w && j <= w + Duration::from_secs(2));
    }

    #[test]
    fn slots_are_spaced_by_the_interval() {
        let now = Instant::now();
        let iv = Duration::from_secs(3);
        let (a, next) = reserve_slot(None, now, iv);
        assert_eq!(a, now);
        let (b, next) = reserve_slot(Some(next), now, iv);
        assert_eq!(b, now + iv);
        let (c, _) = reserve_slot(Some(next), now, iv);
        assert_eq!(c, now + iv * 2);
        // A gate that fell idle does not owe earlier callers' time.
        let later = now + Duration::from_secs(60);
        assert_eq!(reserve_slot(Some(next), later, iv).0, later);
    }

    #[test]
    fn scope_separates_keys_without_storing_them() {
        let a = scope_key("https://x/v1", "key-a");
        assert_ne!(a, scope_key("https://x/v1", "key-b"));
        assert!(!a.contains("key-a"));
    }

    #[tokio::test]
    async fn a_raised_cancel_flag_stops_a_wait() {
        let flag = AtomicBool::new(true);
        assert_eq!(
            sleep_checked(Duration::from_secs(30), Some(&flag)).await,
            Err(SendError::Cancelled)
        );
    }

    /// Serve `replies` (raw HTTP responses) one per connection; returns the
    /// base URL and a request counter.
    fn stub(replies: Vec<String>) -> (String, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        std::thread::spawn(move || {
            for reply in replies {
                let Ok((mut conn, _)) = listener.accept() else {
                    return;
                };
                let mut buf = [0u8; 4096];
                let _ = conn.read(&mut buf);
                counter.fetch_add(1, Ordering::SeqCst);
                let _ = conn.write_all(reply.as_bytes());
            }
        });
        (url, hits)
    }

    fn http(status: &str, extra: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    #[tokio::test]
    async fn a_429_with_retry_after_is_retried_to_success() {
        let (url, hits) = stub(vec![
            http("429 Too Many Requests", "Retry-After: 1\r\n", "slow down"),
            http("200 OK", "", "ok"),
        ]);
        let client = reqwest::Client::new();
        let pacing = Pacing::new(&url, "k", 0);
        let reply = send_with_retry(&pacing, || Ok(client.post(&url)))
            .await
            .unwrap();
        assert_eq!((reply.status.as_u16(), reply.text.as_str()), (200, "ok"));
        assert_eq!(hits.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn a_non_retryable_status_is_returned_without_waiting() {
        let (url, hits) = stub(vec![http("401 Unauthorized", "", "bad key")]);
        let client = reqwest::Client::new();
        let pacing = Pacing::new(&url, "k", 0);
        let reply = send_with_retry(&pacing, || Ok(client.post(&url)))
            .await
            .unwrap();
        assert_eq!(
            (reply.status.as_u16(), reply.text.as_str()),
            (401, "bad key")
        );
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }
}
