use anyhow::Result;
use minicode_network::{Executions, Peer};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::Mutex;
use tokio::task::JoinSet;

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt().with_writer(std::io::stderr).with_env_filter(
        tracing_subscriber::EnvFilter::from_default_env()).init();
    let peer = Arc::new(Peer::new());
    let executions: Executions = Arc::new(Mutex::new(HashMap::new()));
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut requests = JoinSet::new();
    loop {
        let line = tokio::select! {
            line = lines.next_line() => line?,
            result = requests.join_next(), if !requests.is_empty() => {
                match result {
                    Some(Ok(Ok(()))) => {}
                    Some(Ok(Err(error))) => {
                        tracing::error!("native network response send failed: {error:#}");
                    }
                    Some(Err(join_error)) => {
                        tracing::error!("native network request task failed: {join_error:#}");
                    }
                    None => {}
                }
                continue;
            }
        };
        let Some(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let message: Value = match serde_json::from_str(&line) {
            Ok(value) => value,
            Err(error) => {
                tracing::warn!("ignoring malformed native network JSON-RPC line: {error:#}");
                let _ = peer.send(json!({
                    "id": Value::Null,
                    "error": {"code": -32700, "message": format!("malformed JSON-RPC frame: {error:#}")}
                })).await;
                continue;
            }
        };
        if message.get("method").is_none() {
            if let Err(error) = peer.response(message) {
                tracing::warn!("ignoring invalid native network response frame: {error:#}");
            }
            continue;
        }
        let id = message.get("id").cloned();
        let Some(method) = message.get("method").and_then(Value::as_str).map(str::to_string) else {
            let _ = peer.send(json!({
                "id": id.unwrap_or(Value::Null),
                "error": {"code": -32600, "message": "native network request method is not a string"}
            })).await;
            continue;
        };
        let Some(id) = id else {
            tracing::warn!("ignoring native network request without id for method `{method}`");
            let _ = peer.send(json!({
                "id": Value::Null,
                "error": {"code": -32600, "message": "native network request has no id"}
            })).await;
            continue;
        };
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        let peer = Arc::clone(&peer);
        let executions = Arc::clone(&executions);
        requests.spawn(async move {
            let response = match minicode_network::handle(&method, params, Arc::clone(&peer), executions).await {
                Ok(result) => json!({"id":id,"result":result}),
                Err(error) => json!({"id":id,"error":minicode_network::application_http::rpc_error(&error)}),
            };
            peer.send(response).await
        });
    }
    peer.close();
    minicode_network::application_http::close().await?;
    while let Some(result) = requests.join_next().await {
        match result {
            Ok(Ok(())) => {}
            Ok(Err(error)) => tracing::error!("native network shutdown response failed: {error:#}"),
            Err(join_error) => tracing::error!("native network shutdown task failed: {join_error:#}"),
        }
    }
    minicode_network::close(&executions).await
}
