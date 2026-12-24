use crate::messaging::{build_room_state_payload, send_to_client};
use crate::types::{Client, ClientSender, Clients, Rooms, WsMessage};
use crate::utils::now_ms;
use std::time::Duration;

/// How long a disconnected client's room slot is held open, waiting for
/// them to reconnect under the same persistent client_id, before the
/// room is actually torn down / the client is actually removed.
const RECONNECT_GRACE_SECS: u64 = 90;

/// Called when a client's WebSocket ends. Its seat stays reserved for
/// `RECONNECT_GRACE_SECS`; a client that came back has a new sender by then,
/// so the comparison with the ended one leaves it alone.
pub fn schedule_transport_disconnect(
    client_id: String,
    ended_sender: ClientSender,
    clients: Clients,
    rooms: Rooms,
) {
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(RECONNECT_GRACE_SECS)).await;
        let still_gone = |c: &Client| c.sender.same_channel(&ended_sender);
        crate::room::disconnect_if(&client_id, &clients, &rooms, still_gone).await;
    });
}

/// Sent to a client immediately after it reattaches to an existing room
/// (i.e. it reconnected with a client_id that was already a room member).
/// Mirrors the payload shape of the normal join flow so the client's
/// existing `room_state` handler (which also restores host/guest role)
/// needs no special-casing for reconnects.
pub async fn resend_room_state(client_id: &str, room_id: &str, clients: &Clients, rooms: &Rooms) {
    let locked_rooms = rooms.read().await;
    let Some(room) = locked_rooms.get(room_id) else {
        return;
    };
    let locked_clients = clients.read().await;
    let is_owner = locked_clients
        .get(client_id)
        .map(|client| client.user_id == room.owner_user_id)
        .unwrap_or(false);
    send_to_client(
        client_id,
        &locked_clients,
        &WsMessage {
            msg_type: "room_state".to_string(),
            room: Some(room.room_id.clone()),
            client: Some(client_id.to_string()),
            payload: Some(build_room_state_payload(room, &locked_clients, is_owner)),
            ts: now_ms(),
            server_ts: Some(now_ms()),
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_helpers;
    use std::collections::HashMap;
    use std::sync::Arc;
    use tokio::sync::RwLock;

    #[tokio::test(start_paused = true)]
    async fn only_a_client_that_stayed_away_loses_their_seat() {
        for came_back in [false, true] {
            let clients = test_helpers::create_clients();
            let rooms = test_helpers::create_rooms();
            let rx = test_helpers::setup_room_with_host(
                &mut *clients.write().await,
                &mut *rooms.write().await,
                "host-1",
            );
            let ended = clients.read().await["host-1"].sender.clone();
            drop(rx);
            schedule_transport_disconnect("host-1".into(), ended, clients.clone(), rooms.clone());
            let (fresh, _fresh_rx) = tokio::sync::mpsc::channel(4);
            if came_back {
                clients.write().await.get_mut("host-1").unwrap().sender = fresh;
            }
            tokio::time::sleep(Duration::from_secs(RECONNECT_GRACE_SECS + 1)).await;
            assert_eq!(clients.read().await.contains_key("host-1"), came_back);
        }
    }

    #[tokio::test]
    async fn resend_room_state_sends_to_existing_room_member() {
        let mut clients_map = HashMap::new();
        let (client, mut rx) = test_helpers::create_client_with_rx("u1", "Host", true);
        clients_map.insert("host-1".to_string(), client);
        let clients: Clients = Arc::new(RwLock::new(clients_map));

        let mut rooms_map = HashMap::new();
        rooms_map.insert(
            "room-1".to_string(),
            test_helpers::create_room("room-1", "host-1"),
        );
        let rooms: Rooms = Arc::new(RwLock::new(rooms_map));

        resend_room_state("host-1", "room-1", &clients, &rooms).await;

        let received = test_helpers::recv_msg(&mut rx);
        assert!(received.is_some());
        assert_eq!(received.unwrap().msg_type, "room_state");
    }

    #[tokio::test]
    async fn resend_room_state_noop_for_unknown_room() {
        let clients: Clients = Arc::new(RwLock::new(HashMap::new()));
        let rooms: Rooms = Arc::new(RwLock::new(HashMap::new()));
        resend_room_state("host-1", "does-not-exist", &clients, &rooms).await;
    }
}
