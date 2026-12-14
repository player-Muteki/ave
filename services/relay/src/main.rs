mod bridge;

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let address = std::env::var("AVE_RELAY_LISTEN").unwrap_or_else(|_| "127.0.0.1:4319".into());
    let listener = tokio::net::TcpListener::bind(address).await?;
    println!("Listening on {}", listener.local_addr()?);
    bridge::serve(listener).await
}
