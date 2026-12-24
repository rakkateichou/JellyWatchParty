use super::constants::CLIENT_CHANNEL_BUFFER;
use super::dispatch::client_msg;
use crate::auth::JwtConfig;
use crate::messaging::{send_room_list, send_to_client};
use crate::types::{ClientReceiver, ClientSender, Clients, Rooms, WsMessage};
use crate::utils::now_ms;
use axum::extract::ws::{Message, WebSocket};
use futures::stream::SplitSink;
use futures::{SinkExt, StreamExt};
use log::info;
use std::sync::Arc;
use tokio::sync::mpsc;

fn new_resume_secret() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

fn register_client(
    client_sender: ClientSender,
    jwt_config: &Arc<JwtConfig>,
) -> crate::types::Client {
    let now = now_ms();
    let authenticated = !jwt_config.enabled;
    let (user_id, user_name) = if authenticated {
        ("anonymous".to_string(), "Anonymous".to_string())
    } else {
        ("".to_string(), "".to_string())
    };

    crate::types::Client {
        sender: client_sender,
        room_id: None,
        user_id,
        user_name,
        authenticated,
        message_count: 0,
        last_reset: now,
        last_seen: now,
        resume_secret: new_resume_secret(),
        status: None,
    }
}

fn send_client_hello(
    client_id: &str,
    locked_clients: &std::collections::HashMap<String, crate::types::Client>,
) {
    let Some(client) = locked_clients.get(client_id) else {
        return;
    };
    send_to_client(
        client_id,
        locked_clients,
        &WsMessage {
            msg_type: "client_hello".to_string(),
            room: None,
            client: Some(client_id.to_string()),
            payload: Some(serde_json::json!({
                "client_id": client_id,
                "resume_secret": client.resume_secret,
            })),
            ts: now_ms(),
            server_ts: Some(now_ms()),
        },
    );
}

/// IDs identify participants; they are public and never authorize resumption.
fn is_plausible_client_id(id: &str) -> bool {
    id.len() == 36 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

/// Writes queued frames to the socket until every sender is gone: the client
/// was removed, or a newer connection took over its seat.
async fn forward_outbound(mut outbound: ClientReceiver, mut socket: SplitSink<WebSocket, Message>) {
    while let Some(message) = outbound.recv().await {
        if socket
            .send(Message::Text(message.into_text().into()))
            .await
            .is_err()
        {
            return;
        }
    }
    let _ = socket.close().await;
}

/// Gives a provisional connection the seat it asked for, if its `auth` message
/// proves the seat is its own. Returns the room it was sitting in.
///
/// With accounts on, that takes a valid token for the same user. A network
/// switch leaves the old socket looking open for a minute or more, so a page
/// that also knows the seat's resume secret need not wait for it to die; a
/// second tab of the same user doesn't know it and stays a separate viewer.
async fn try_resume(
    provisional_id: &str,
    requested_id: &str,
    text: &str,
    clients: &Clients,
    jwt_config: &JwtConfig,
) -> Option<Option<String>> {
    if text.len() > super::constants::MAX_MESSAGE_SIZE {
        return None;
    }
    let message = serde_json::from_str::<serde_json::Value>(text).ok()?;
    if message["type"] != "auth" {
        return None;
    }
    let payload = &message["payload"];
    let user_id = match payload["token"].as_str() {
        Some(token) if jwt_config.enabled => Some(jwt_config.validate_token(token).ok()?.sub),
        _ if jwt_config.enabled => return None,
        _ => None,
    };

    let mut locked = clients.write().await;
    let seat = locked.get(requested_id)?;
    let knows_secret = payload["resume_secret"].as_str() == Some(seat.resume_secret.as_str());
    let allowed = match user_id {
        Some(user_id) => {
            seat.authenticated
                && seat.user_id == user_id
                && (knows_secret || seat.sender.is_closed())
        }
        None => knows_secret,
    };
    if !allowed {
        return None;
    }
    let sender = locked.remove(provisional_id)?.sender;
    let seat = locked.get_mut(requested_id)?;
    // Dropping the old sender also closes the connection it belonged to.
    seat.sender = sender;
    seat.last_seen = now_ms();
    seat.resume_secret = new_resume_secret();
    let room_id = seat.room_id.clone();
    info!("Client {} resumed", requested_id);
    send_client_hello(requested_id, &locked);
    Some(room_id)
}

pub async fn client_connection(
    ws: WebSocket,
    clients: Clients,
    rooms: Rooms,
    jwt_config: Arc<JwtConfig>,
    requested_client_id: Option<String>,
) {
    let (client_ws_sender, mut client_ws_rcv) = ws.split();
    let (client_sender, client_rcv) = mpsc::channel(CLIENT_CHANNEL_BUFFER);
    // The client entry owns the only lasting sender, so replacing or removing
    // the entry ends this connection instead of leaving it dangling.
    let own_sender = client_sender.downgrade();
    let mut forward_task = tokio::task::spawn(forward_outbound(client_rcv, client_ws_sender));

    let requested_id = requested_client_id
        .filter(|id| is_plausible_client_id(id))
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

    // A colliding ID starts unauthenticated under a provisional identity and
    // has to earn the seat with its `auth` message.
    let mut client_id = {
        let mut locked_clients = clients.write().await;
        let id = if locked_clients.contains_key(&requested_id) {
            uuid::Uuid::new_v4().to_string()
        } else {
            requested_id.clone()
        };
        locked_clients.insert(id.clone(), register_client(client_sender, &jwt_config));
        send_client_hello(&id, &locked_clients);
        id
    };

    send_room_list(&client_id, &clients, &rooms).await;

    loop {
        let received = tokio::select! {
            received = client_ws_rcv.next() => received,
            _ = &mut forward_task => break,
        };
        let text = match received {
            Some(Ok(Message::Text(text))) => text,
            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
            Some(Ok(_)) => continue,
        };

        let mut resumed_room = None;
        if client_id != requested_id {
            if let Some(room_id) =
                try_resume(&client_id, &requested_id, &text, &clients, &jwt_config).await
            {
                client_id = requested_id.clone();
                resumed_room = room_id;
            }
        }
        let still_seated = match own_sender.upgrade() {
            Some(own) => clients
                .read()
                .await
                .get(&client_id)
                .is_some_and(|client| client.sender.same_channel(&own)),
            None => false,
        };
        if !still_seated {
            break;
        }
        client_msg(&client_id, &text, &clients, &rooms, &jwt_config).await;
        if let Some(room_id) = resumed_room {
            crate::room::resend_room_state(&client_id, &room_id, &clients, &rooms).await;
        }
    }

    forward_task.abort();
    if let Some(ended_sender) = own_sender.upgrade() {
        crate::room::schedule_transport_disconnect(client_id, ended_sender, clients, rooms);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn register_client_jwt_disabled() {
        let (tx, _rx) = mpsc::channel(10);
        let jwt_config = Arc::new(JwtConfig {
            secret: String::new(),
            audience: "test".to_string(),
            issuer: "test".to_string(),
            enabled: false,
        });
        let client = register_client(tx, &jwt_config);
        assert!(client.authenticated);
        assert_eq!(client.user_id, "anonymous");
        assert_eq!(client.user_name, "Anonymous");
    }

    #[test]
    fn register_client_jwt_enabled() {
        let (tx, _rx) = mpsc::channel(10);
        let jwt_config = Arc::new(JwtConfig {
            secret: "some-secret".to_string(),
            audience: "test".to_string(),
            issuer: "test".to_string(),
            enabled: true,
        });
        let client = register_client(tx, &jwt_config);
        assert!(!client.authenticated);
        assert_eq!(client.user_id, "");
        assert_eq!(client.user_name, "");
    }

    #[test]
    fn plausible_client_id_accepts_uuid() {
        assert!(is_plausible_client_id(
            "550e8400-e29b-41d4-a716-446655440000"
        ));
    }

    #[test]
    fn plausible_client_id_rejects_garbage() {
        assert!(!is_plausible_client_id("not-a-uuid"));
        assert!(!is_plausible_client_id(""));
        assert!(!is_plausible_client_id(&"a".repeat(500)));
    }

    const SEAT: &str = "550e8400-e29b-41d4-a716-446655440000";

    type TestSocket = tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >;

    /// The next JSON frame, or `None` once the server has closed the socket.
    async fn receive(socket: &mut TestSocket) -> Option<serde_json::Value> {
        let frame = tokio::time::timeout(std::time::Duration::from_secs(3), socket.next())
            .await
            .expect("the server neither answered nor closed the socket")?
            .ok()?;
        serde_json::from_str(frame.to_text().ok()?).ok()
    }

    async fn receive_json(socket: &mut TestSocket) -> serde_json::Value {
        receive(socket).await.expect("the server closed the socket")
    }

    async fn send_json(socket: &mut TestSocket, message: serde_json::Value) {
        socket
            .send(tokio_tungstenite::tungstenite::Message::text(
                message.to_string(),
            ))
            .await
            .unwrap();
    }

    fn jwt_config(enabled: bool) -> Arc<JwtConfig> {
        Arc::new(JwtConfig {
            secret: "test-secret-for-resumption-tests-only".into(),
            audience: "test".into(),
            issuer: "test".into(),
            enabled,
        })
    }

    fn token_for(user: &str, config: &JwtConfig) -> String {
        let claims = crate::auth::Claims {
            sub: user.into(),
            name: user.into(),
            aud: "test".into(),
            iss: "test".into(),
            exp: (now_ms() / 1000 + 300) as usize,
            iat: (now_ms() / 1000) as usize,
        };
        jsonwebtoken::encode(
            &jsonwebtoken::Header::default(),
            &claims,
            &jsonwebtoken::EncodingKey::from_secret(config.secret.as_bytes()),
        )
        .unwrap()
    }

    async fn spawn_server(clients: &Clients, rooms: &Rooms, config: Arc<JwtConfig>) -> String {
        let app = crate::routes::build_router(
            clients.clone(),
            rooms.clone(),
            config,
            Arc::new(Vec::new()),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "ws://{}/ws?client_id={}",
            listener.local_addr().unwrap(),
            SEAT
        );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        url
    }

    async fn connect(url: &str) -> TestSocket {
        tokio_tungstenite::connect_async(url).await.unwrap().0
    }

    async fn check_resume(user: &str, old_transport_open: bool) {
        let clients = crate::test_helpers::create_clients();
        let rooms = crate::test_helpers::create_rooms();
        let (mut existing, rx) = crate::test_helpers::create_client_with_rx("owner", "Owner", true);
        existing.room_id = Some("room-1".into());
        clients.write().await.insert(SEAT.into(), existing);
        rooms.write().await.insert(
            "room-1".into(),
            crate::test_helpers::create_room("room-1", SEAT),
        );
        let held_receiver = if old_transport_open {
            Some(rx)
        } else {
            drop(rx);
            None
        };
        let config = jwt_config(true);
        let token = token_for(user, &config);
        let url = spawn_server(&clients, &rooms, config).await;
        let mut socket = connect(&url).await;
        let hello = receive_json(&mut socket).await;
        let provisional = hello["payload"]["client_id"].as_str().unwrap().to_string();
        assert_ne!(provisional, SEAT);
        // Before authentication, even a requested owner's public ID cannot read rooms.
        send_json(&mut socket, serde_json::json!({"type":"list_rooms","ts":1})).await;
        assert_eq!(receive_json(&mut socket).await["type"], "error");
        send_json(
            &mut socket,
            serde_json::json!({"type":"auth","payload":{"token":token},"ts":1}),
        )
        .await;
        if user == "owner" && !old_transport_open {
            assert_eq!(
                receive_json(&mut socket).await["payload"]["client_id"],
                SEAT
            );
            assert_eq!(receive_json(&mut socket).await["type"], "auth_success");
            assert_eq!(receive_json(&mut socket).await["type"], "room_list");
            assert_eq!(receive_json(&mut socket).await["room"], "room-1");
            assert!(!clients.read().await.contains_key(&provisional));
        } else {
            assert_eq!(receive_json(&mut socket).await["type"], "auth_success");
            assert_eq!(receive_json(&mut socket).await["type"], "room_list");
            let locked = clients.read().await;
            assert_eq!(locked.get(SEAT).unwrap().user_id, "owner");
            assert!(locked.get(&provisional).unwrap().room_id.is_none());
        }
        drop(held_receiver);
    }

    #[tokio::test]
    async fn same_user_can_resume_a_disconnected_transport() {
        check_resume("owner", false).await;
    }
    #[tokio::test]
    async fn another_user_cannot_resume_a_public_participant_id() {
        check_resume("guest", false).await;
    }
    #[tokio::test]
    async fn a_second_tab_cannot_replace_an_active_transport() {
        check_resume("owner", true).await;
    }

    /// Wi-Fi to mobile data: the old socket still looks open to the server.
    #[tokio::test]
    async fn the_same_page_takes_its_seat_back_from_its_own_stale_socket() {
        for accounts in [true, false] {
            let clients = crate::test_helpers::create_clients();
            let rooms = crate::test_helpers::create_rooms();
            let config = jwt_config(accounts);
            let auth = |user: &str, secret: &serde_json::Value| {
                let mut payload = serde_json::json!({ "resume_secret": secret });
                if accounts {
                    payload["token"] = token_for(user, &config).into();
                }
                serde_json::json!({ "type": "auth", "payload": payload, "ts": 1 })
            };
            let url = spawn_server(&clients, &rooms, config.clone()).await;

            let mut old = connect(&url).await;
            let first = receive_json(&mut old).await["payload"].clone();
            assert_eq!(first["client_id"], SEAT);
            let secret = first["resume_secret"].clone();
            send_json(&mut old, auth("owner", &serde_json::Value::Null)).await;
            while !clients.read().await[SEAT].authenticated {
                tokio::task::yield_now().await;
            }

            // Knowing the secret is no use to a different account.
            if accounts {
                let mut thief = connect(&url).await;
                receive_json(&mut thief).await;
                send_json(&mut thief, auth("guest", &secret)).await;
                assert_eq!(receive_json(&mut thief).await["type"], "auth_success");
            }

            let mut fresh = connect(&url).await;
            assert_ne!(receive_json(&mut fresh).await["payload"]["client_id"], SEAT);
            send_json(&mut fresh, auth("owner", &secret)).await;
            let hello = loop {
                let message = receive_json(&mut fresh).await;
                if message["type"] == "client_hello" {
                    break message["payload"].clone();
                }
            };
            assert_eq!(hello["client_id"], SEAT);
            assert_ne!(hello["resume_secret"], secret, "a used secret is replaced");

            // The stale socket is closed, and its end doesn't cost the seat.
            while receive(&mut old).await.is_some() {}
            assert!(clients.read().await.contains_key(SEAT));
        }
    }
}
