use futures_util::{SinkExt, StreamExt};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::{Mutex, Semaphore, oneshot},
    time::timeout,
};
use tokio_tungstenite::{
    WebSocketStream, accept_hdr_async_with_config,
    tungstenite::{
        Message,
        handshake::server::{ErrorResponse, Request, Response},
        protocol::WebSocketConfig,
    },
};

type Socket = WebSocketStream<TcpStream>;
type Routes = Arc<Mutex<HashMap<String, Vec<oneshot::Sender<Socket>>>>>;
const HANDSHAKE: Duration = Duration::from_secs(10);
const IDLE: Duration = Duration::from_secs(90);

pub async fn serve(listener: TcpListener) -> std::io::Result<()> {
    let routes = Routes::default();
    let slots = Arc::new(Semaphore::new(4096));
    loop {
        let (stream, _) = listener.accept().await?;
        let Ok(slot) = slots.clone().try_acquire_owned() else {
            continue;
        };
        let routes = routes.clone();
        tokio::spawn(async move {
            stream.set_nodelay(true).ok();
            connection(stream, routes).await;
            drop(slot);
        });
    }
}

fn parse(path: &str) -> Option<(bool, String)> {
    let (role, key) = path.strip_prefix('/')?.split_once('/')?;
    if key.len() != 64
        || !key
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return None;
    }
    match role {
        "host" => Some((
            true,
            Sha256::digest(key.as_bytes())
                .iter()
                .map(|n| format!("{n:02x}"))
                .collect(),
        )),
        "join" => Some((false, key.to_owned())),
        _ => None,
    }
}

async fn connection(stream: TcpStream, routes: Routes) {
    let config = WebSocketConfig::default()
        .read_buffer_size(4096)
        .write_buffer_size(4096)
        .max_frame_size(Some(65535))
        .max_message_size(Some(65535));
    let mut endpoint = None;
    #[allow(clippy::result_large_err)]
    let validate = |request: &Request, response: Response| {
        endpoint = parse(request.uri().path());
        if endpoint.is_none() || request.uri().query().is_some() {
            let mut error = ErrorResponse::new(None);
            *error.status_mut() = 404.try_into().unwrap();
            return Err(error);
        }
        Ok(response)
    };
    let accept = accept_hdr_async_with_config(stream, validate, Some(config));
    let Ok(Ok(mut socket)) = timeout(HANDSHAKE, accept).await else {
        return;
    };
    let Some((host, route)) = endpoint else {
        return;
    };
    if !host {
        let mut map = routes.lock().await;
        if let Some(pool) = map.get_mut(&route) {
            while let Some(send) = pool.pop() {
                match send.send(socket) {
                    Ok(()) => return,
                    Err(back) => socket = back,
                }
            }
        }
        return;
    }

    // The public join address cannot be used to register a new host.
    // No account, ticket, key material or project state is held by the relay.
    let (send, mut join) = oneshot::channel();
    {
        let mut map = routes.lock().await;
        let pool = map.entry(route.clone()).or_default();
        if pool.len() >= 8 {
            return;
        }
        pool.push(send);
    }
    let other = loop {
        tokio::select! {
            peer = &mut join => break peer.ok(),
            next = timeout(IDLE, socket.next()) => match next {
                Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => continue,
                _ => break None,
            }
        }
    };
    drop(join);
    {
        let mut map = routes.lock().await;
        if let Some(pool) = map.get_mut(&route) {
            pool.retain(|tx| !tx.is_closed());
            if pool.is_empty() {
                map.remove(&route);
            }
        }
    }
    if let Some(other) = other {
        forward(socket, other).await;
    }
}

async fn forward(mut host: Socket, mut client: Socket) {
    let mut ping = tokio::time::interval(Duration::from_secs(30));
    ping.tick().await;
    let mut heard_client = true;
    let mut heard_host = true;
    loop {
        let (frame, target) = tokio::select! {
            next = host.next() => { heard_host = true; (next, &mut client) },
            next = client.next() => { heard_client = true; (next, &mut host) },
            _ = ping.tick() => {
                if !heard_client || !heard_host { return; }
                heard_host = false;
                heard_client = false;
                let probe = async {
                    host.send(Message::Ping(Default::default())).await?;
                    client.send(Message::Ping(Default::default())).await
                };
                if !matches!(timeout(HANDSHAKE, probe).await, Ok(Ok(()))) { return; }
                continue;
            }
        };
        match frame {
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            Some(Ok(data @ Message::Binary(_))) => {
                if !matches!(timeout(IDLE, target.send(data)).await, Ok(Ok(()))) {
                    return;
                }
            }
            Some(Ok(Message::Close(close))) => {
                let _ = timeout(HANDSHAKE, target.close(close)).await;
                return;
            }
            _ => return,
        }
    }
}
