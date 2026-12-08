//! Owned NDJSON boundary for the pinned Codex HTTP client and configuration owner.
//! All HTTP, TLS, proxy, redirect and error classification belongs to codex-http-client.
use anyhow::{Context, Result, bail, ensure};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use codex_http_client::{ByteStream, ClientRouteClass, DestinationPolicy, HttpClientBuilder,
    HttpClientFactory, HttpClientTlsConfig, HttpTransport, NetworkPermit, NetworkPolicy,
    NetworkPolicyController, NetworkPolicyDenied, OutboundProxyPolicy, Request,
    ReqwestTransport, RouteAwareClientPool, TransportError};
use futures::StreamExt;
use http::{HeaderMap, HeaderName, HeaderValue, Method};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::sync::{Mutex, watch};

#[derive(Debug)]
struct SourceError(TransportError);
impl std::fmt::Display for SourceError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(formatter)
    }
}
impl std::error::Error for SourceError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> { Some(&self.0) }
}
fn source_error(error: TransportError) -> anyhow::Error { SourceError(error).into() }

/// The enum is matched in Rust; neither this bridge nor Python parses error messages.
pub fn rpc_error(error: &anyhow::Error) -> Value {
    let Some(SourceError(source)) = error.downcast_ref::<SourceError>() else {
        return json!({"code": -32000, "message": format!("{error:#}")});
    };
    let mut data = json!({"source": "codex-http-client::TransportError",
        "sourceCommit": crate::SOURCE_COMMIT});
    match source {
        TransportError::Policy(reason) => {
            data["variant"] = json!("Policy");
            data["reason"] = json!(match reason {
                NetworkPolicyDenied::Unavailable => "Unavailable",
                NetworkPolicyDenied::Destination => "Destination",
                NetworkPolicyDenied::Revoked => "Revoked",
                NetworkPolicyDenied::UnsupportedTransport => "UnsupportedTransport",
            });
        }
        TransportError::Http { status, url, headers, body, retry_after } => {
            data["variant"] = json!("Http");
            data["status"] = json!(status.as_u16());
            data["url"] = json!(url);
            data["headers"] = json!(headers.as_ref().map(header_values));
            data["body"] = json!(body);
            data["retryAfterRemainingNanos"] = json!(retry_after.map(|advice|
                advice.remaining_delay().as_nanos().to_string()));
        }
        TransportError::RetryLimit => data["variant"] = json!("RetryLimit"),
        TransportError::Timeout => data["variant"] = json!("Timeout"),
        TransportError::Connection(_) => data["variant"] = json!("Connection"),
        TransportError::Network(_) => data["variant"] = json!("Network"),
        TransportError::Build(_) => data["variant"] = json!("Build"),
        TransportError::ResponseTooLarge { max_bytes } => {
            data["variant"] = json!("ResponseTooLarge");
            data["maxBytes"] = json!(max_bytes);
        }
    }
    json!({"code": -32000, "message": source.to_string(), "data": data})
}

fn header_values(headers: &HeaderMap) -> Vec<(String, String)> {
    headers.iter().map(|(name, value)|
        (name.as_str().to_string(), STANDARD.encode(value.as_bytes()))).collect()
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OwnerInput {
    owner_id: String,
    generation: u64,
    #[serde(default)]
    managed: bool,
    #[serde(default = "yes")]
    available: bool,
    allowed_hosts: Option<BTreeSet<String>>,
}
fn yes() -> bool { true }

struct Owner {
    generation: u64,
    controller: NetworkPolicyController,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClientInput {
    client_id: String,
    owner: OwnerInput,
    outbound_proxy_policy: String,
    #[serde(default)]
    system_proxy_fallback: bool,
    #[serde(default)]
    sensitive_header_protection: bool,
    #[serde(default)]
    chatgpt_cookies: Vec<String>,
    #[serde(default)]
    direct_proxy: bool,
    #[serde(default = "yes")]
    follow_redirects: bool,
    #[serde(default)]
    codex_default_headers: bool,
    connect_timeout_millis: Option<u64>,
    root_certificate_pem: Option<String>,
    client_identity_pem: Option<String>,
}

struct Client {
    policy: NetworkPolicy,
    transport: ReqwestTransport,
}

struct RequestSlot {
    client_id: String,
    permit: NetworkPermit,
    cancelled: watch::Sender<bool>,
    lifetime: Mutex<()>,
    stream: Mutex<Option<ByteStream>>,
}

#[derive(Default)]
struct State {
    owners: HashMap<String, Owner>,
    clients: HashMap<String, Arc<Client>>,
    requests: HashMap<String, Arc<RequestSlot>>,
    early_close: HashSet<String>,
}

static STATE: OnceLock<Mutex<State>> = OnceLock::new();
fn state() -> &'static Mutex<State> { STATE.get_or_init(|| Mutex::new(State::default())) }

fn synchronize_owner(state: &mut State, input: &OwnerInput) -> Result<NetworkPolicy> {
    if !input.managed { return Ok(NetworkPolicy::unmanaged()); }
    let owner = state.owners.entry(input.owner_id.clone()).or_insert_with(|| Owner {
        generation: input.generation, controller: NetworkPolicyController::default(),
    });
    if input.generation < owner.generation {
        return Err(source_error(TransportError::Policy(NetworkPolicyDenied::Revoked)));
    }
    let policy = owner.controller.policy();
    if input.generation != owner.generation {
        policy.invalidate();
        owner.generation = input.generation;
    }
    if input.available {
        let destinations = match &input.allowed_hosts {
            Some(allowed_hosts) => DestinationPolicy::Restricted { allowed_hosts: allowed_hosts.clone() },
            None => DestinationPolicy::Unrestricted,
        };
        ensure!(owner.controller.publish(policy.revision(), destinations),
            "Source policy publication lost its current generation");
    } else {
        owner.controller.unavailable(policy.revision());
    }
    Ok(policy)
}

async fn build_client(input: ClientInput, policy: NetworkPolicy) -> Result<Client> {
    let proxy = match input.outbound_proxy_policy.as_str() {
        "ReqwestDefault" => OutboundProxyPolicy::ReqwestDefault,
        "RespectSystemProxy" => OutboundProxyPolicy::RespectSystemProxy,
        _ => return Err(source_error(TransportError::Build("unknown Source outbound proxy policy".into()))),
    };
    let policy = policy.for_current_account();
    let mut factory = HttpClientFactory::new(proxy).with_network_policy(policy.clone());
    if input.system_proxy_fallback { factory = factory.with_system_proxy_fallback(); }
    if input.sensitive_header_protection { factory = factory.with_sensitive_header_protection(); }
    let cookies = input.chatgpt_cookies.iter().map(|cookie|
        HeaderValue::from_bytes(cookie.as_bytes()).map_err(|error|
            source_error(TransportError::Build(error.to_string())))).collect::<Result<Vec<_>>>()?;
    if !cookies.is_empty() { factory = factory.with_chatgpt_cookies(cookies); }
    if input.codex_default_headers && !input.direct_proxy
        && input.connect_timeout_millis.is_none() && input.root_certificate_pem.is_none()
        && input.client_identity_pem.is_none() {
        let redirect = if input.follow_redirects {
            codex_login::default_client::ClientRedirectPolicy::Default
        } else {
            codex_login::default_client::ClientRedirectPolicy::Reject
        };
        let transport = codex_login::default_client::create_transport_for_routes_async(
            factory, ClientRouteClass::Api, redirect).await.map_err(|error|
                source_error(TransportError::Build(error.to_string())))?;
        return Ok(Client { policy, transport });
    }
    let mut builder = HttpClientBuilder::new().without_request_logging();
    if input.codex_default_headers {
        builder = builder.default_headers(codex_login::default_client::default_headers())
            .with_chatgpt_cloudflare_cookie_store();
    }
    if !input.follow_redirects { builder = builder.without_redirects(); }
    if let Some(timeout) = input.connect_timeout_millis {
        builder = builder.connect_timeout(Duration::from_millis(timeout));
    }
    let mut tls = HttpClientTlsConfig::default();
    if let Some(pem) = input.root_certificate_pem {
        tls = tls.with_root_certificate_pem(pem.as_bytes()).map_err(|error|
            source_error(TransportError::Build(error.to_string())))?;
    }
    if let Some(pem) = input.client_identity_pem {
        tls = tls.with_client_identity_pem(pem.as_bytes()).map_err(|error|
            source_error(TransportError::Build(error.to_string())))?;
    }
    // with_tls_config exports only build_with_tls's original private assignment.
    let mut pool = RouteAwareClientPool::with_builder(factory, ClientRouteClass::Api,
        builder.with_tls_config(tls)).with_tls_backend_fallback();
    if input.direct_proxy { pool = pool.with_direct_proxy(); }
    Ok(Client { policy, transport: ReqwestTransport::from_route_aware_client_pool(pool) })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HttpInput {
    client_id: String,
    request_id: String,
    method: String,
    url: String,
    #[serde(default)]
    headers: Vec<(String, String, bool)>,
    body_base64: Option<String>,
    timeout_millis: Option<u64>,
    response_body_limit_bytes: Option<usize>,
}

fn source_request(input: &HttpInput) -> Result<Request> {
    let method = Method::from_bytes(input.method.as_bytes()).map_err(|error|
        source_error(TransportError::Build(error.to_string())))?;
    let mut request = Request::new(method, input.url.clone());
    for (name, encoded, sensitive) in &input.headers {
        let name = HeaderName::from_bytes(name.as_bytes()).map_err(|error|
            source_error(TransportError::Build(error.to_string())))?;
        let bytes = STANDARD.decode(encoded).map_err(|error|
            source_error(TransportError::Build(error.to_string())))?;
        let mut value = HeaderValue::from_bytes(&bytes).map_err(|error|
            source_error(TransportError::Build(error.to_string())))?;
        value.set_sensitive(*sensitive);
        request.headers.append(name, value);
    }
    if let Some(encoded) = &input.body_base64 {
        let bytes = STANDARD.decode(encoded).map_err(|error|
            source_error(TransportError::Build(error.to_string())))?;
        request = request.with_raw_body(bytes);
    }
    request.timeout = input.timeout_millis.map(Duration::from_millis);
    request.response_body_limit_bytes = input.response_body_limit_bytes;
    Ok(request)
}

async fn request(input: HttpInput) -> Result<Value> {
    let source = source_request(&input)?;
    let (client, slot) = {
        let mut state = state().lock().await;
        let client = state.clients.get(&input.client_id).context("Source HTTP client is closed")?.clone();
        let destination = input.url.parse().map_err(|error: url::ParseError|
            source_error(TransportError::Build(error.to_string())))?;
        let permit = client.policy.acquire(&destination).map_err(|error|
            source_error(error.into()))?;
        let cancelled = watch::channel(state.early_close.remove(&input.request_id)).0;
        let slot = Arc::new(RequestSlot { client_id: input.client_id.clone(), permit, cancelled,
            lifetime: Mutex::new(()), stream: Mutex::new(None) });
        ensure!(!state.requests.contains_key(&input.request_id), "duplicate Source request ID");
        state.requests.insert(input.request_id.clone(), slot.clone());
        (client, slot)
    };
    let lifetime = slot.lifetime.lock().await;
    let mut cancelled = slot.cancelled.subscribe();
    let response = tokio::select! {
        biased;
        _ = cancelled.wait_for(|closed| *closed) => bail!("Source HTTP request cancelled"),
        result = slot.permit.run(client.transport.stream(source)) =>
            result.map_err(|error| source_error(error.into()))?.map_err(source_error)?,
    };
    let headers = header_values(&response.headers);
    *slot.stream.lock().await = Some(response.bytes);
    drop(lifetime);
    // No body consumer is required to release an idle revoked native response.
    let revocation_slot = Arc::clone(&slot);
    tokio::spawn(async move {
        let mut cancelled = revocation_slot.cancelled.subscribe();
        tokio::select! {
            _ = revocation_slot.permit.revoked() => {}
            _ = cancelled.wait_for(|closed| *closed) => {}
        }
        let _lifetime = revocation_slot.lifetime.lock().await;
        revocation_slot.stream.lock().await.take();
    });
    Ok(json!({"status":response.status.as_u16(), "headers": headers, "requestId":input.request_id}))
}

async fn read(request_id: &str) -> Result<Value> {
    let slot = state().lock().await.requests.get(request_id).context("Source HTTP response is closed")?.clone();
    let _lifetime = slot.lifetime.lock().await;
    slot.permit.check().map_err(|error| source_error(error.into()))?;
    if *slot.cancelled.borrow() { bail!("Source HTTP response cancelled"); }
    let mut guard = slot.stream.lock().await;
    let Some(stream) = guard.as_mut() else { return Ok(json!({"bodyBase64":Value::Null})); };
    let mut cancelled = slot.cancelled.subscribe();
    let next = tokio::select! {
        biased;
        _ = cancelled.wait_for(|closed| *closed) => {
            guard.take();
            bail!("Source HTTP response cancelled");
        }
        result = slot.permit.run(stream.next()) => result.map_err(|error| source_error(error.into()))?,
    };
    match next {
        Some(Ok(bytes)) => Ok(json!({"bodyBase64":STANDARD.encode(bytes)})),
        Some(Err(error)) => { guard.take(); Err(source_error(error)) }
        None => { guard.take(); Ok(json!({"bodyBase64":Value::Null})) }
    }
}

async fn close_slot(slot: Arc<RequestSlot>) {
    slot.cancelled.send_replace(true);
    let _lifetime = slot.lifetime.lock().await;
    slot.stream.lock().await.take();
}

pub async fn handle(method: &str, params: Value) -> Result<Value> {
    match method {
        "applicationHttp/publishPolicy" => {
            let input: OwnerInput = serde_json::from_value(params)?;
            synchronize_owner(&mut *state().lock().await, &input)?;
            Ok(json!({"published":true}))
        }
        "applicationHttp/createClient" => {
            let input: ClientInput = serde_json::from_value(params)?;
            let id = input.client_id.clone();
            let mut state = state().lock().await;
            ensure!(!state.clients.contains_key(&id), "duplicate Source HTTP client ID");
            let policy = synchronize_owner(&mut state, &input.owner)?;
            let client = build_client(input, policy).await?;
            state.clients.insert(id, Arc::new(client));
            Ok(json!({"created":true}))
        }
        "applicationHttp/request" => request(serde_json::from_value(params)?).await,
        "applicationHttp/read" => read(params["requestId"].as_str().context("Source HTTP read has no request ID")?).await,
        "applicationHttp/closeRequest" => {
            let id = params["requestId"].as_str().context("Source HTTP close has no request ID")?;
            let slot = {
                let mut state = state().lock().await;
                let slot = state.requests.remove(id);
                if slot.is_none() { state.early_close.insert(id.to_string()); }
                slot
            };
            if let Some(slot) = slot { close_slot(slot).await; }
            Ok(json!({"closed":true}))
        }
        "applicationHttp/closeClient" => {
            let id = params["clientId"].as_str().context("Source HTTP close has no client ID")?;
            let slots = {
                let mut state = state().lock().await;
                state.clients.remove(id);
                let ids = state.requests.iter().filter(|(_, slot)| slot.client_id == id)
                    .map(|(id, _)| id.clone()).collect::<Vec<_>>();
                ids.into_iter().filter_map(|id| state.requests.remove(&id)).collect::<Vec<_>>()
            };
            // Cancel all before waiting for any one body consumer.
            for slot in &slots { slot.cancelled.send_replace(true); }
            for slot in slots { close_slot(slot).await; }
            Ok(json!({"closed":true}))
        }
        _ => bail!("unknown native application HTTP method"),
    }
}

pub async fn close() -> Result<()> {
    let slots = {
        let mut state = state().lock().await;
        state.clients.clear();
        state.owners.clear();
        state.early_close.clear();
        std::mem::take(&mut state.requests)
    };
    for slot in slots.values() { slot.cancelled.send_replace(true); }
    for (_, slot) in slots { close_slot(slot).await; }
    Ok(())
}
