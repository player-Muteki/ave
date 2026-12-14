use futures_util::{SinkExt, StreamExt};
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::time::Duration;
use tokio::time::timeout;
use tokio_tungstenite::{connect_async, tungstenite::Message};

struct Relay(Child);
impl Drop for Relay {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[tokio::test]
async fn one_to_one_opaque_binary_pipe_and_no_text() {
    let mut relay = Relay(
        Command::new(env!("CARGO_BIN_EXE_ave-relay"))
            .env("AVE_RELAY_LISTEN", "127.0.0.1:0")
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let mut address = String::new();
    BufReader::new(relay.0.stdout.take().unwrap())
        .read_line(&mut address)
        .unwrap();
    let base = format!(
        "ws://{}",
        address.trim().strip_prefix("Listening on ").unwrap()
    );
    let private = "12".repeat(32);
    let route: String = Sha256::digest(private.as_bytes())
        .iter()
        .map(|n| format!("{n:02x}"))
        .collect();
    timeout(Duration::from_secs(5), async {
        assert!(connect_async(format!("{base}/host/no")).await.is_err());
        let (mut host, _) = connect_async(format!("{base}/host/{private}"))
            .await
            .unwrap();
        let (mut client, _) = connect_async(format!("{base}/join/{route}")).await.unwrap();
        let packet = Message::binary(vec![131; 65535]);
        client.send(packet.clone()).await.unwrap();
        assert_eq!(host.next().await.unwrap().unwrap(), packet);
        host.send(Message::binary(vec![201; 48])).await.unwrap();
        assert_eq!(
            client.next().await.unwrap().unwrap(),
            Message::binary(vec![201; 48])
        );
        client.send(Message::text("plaintext")).await.unwrap();
        assert!(!matches!(host.next().await, Some(Ok(Message::Text(_)))));
        let (mut alone, _) = connect_async(format!("{base}/join/{route}")).await.unwrap();
        assert!(!matches!(alone.next().await, Some(Ok(Message::Binary(_)))));
    })
    .await
    .unwrap();
}
