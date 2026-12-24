use super::super::validation::sanitize_name;
use crate::messaging::broadcast_participants;
use crate::types::{Client, Clients, IncomingMessage, Rooms};

/// What a client may say about its own playback. The panel turns these into
/// the coloured dot next to each name.
const STATUSES: [&str; 4] = ["synced", "syncing", "buffering", "idle"];

/// Applies `change` to the sender's own entry and, if that altered anything,
/// sends the room the updated participant list.
async fn update_self(
    client_id: &str,
    clients: &Clients,
    rooms: &Rooms,
    change: impl FnOnce(&mut Client) -> bool,
) {
    let locked_rooms = rooms.read().await;
    let mut locked_clients = clients.write().await;
    let Some(client) = locked_clients.get_mut(client_id) else {
        return;
    };
    if !change(client) {
        return;
    }
    let room = client.room_id.as_ref().and_then(|id| locked_rooms.get(id));
    if let Some(room) = room {
        broadcast_participants(room, &locked_clients, None, None);
    }
}

/// `set_name`: the participant picked or changed their nickname mid-session.
pub(in crate::ws) async fn handle_set_name(
    client_id: &str,
    parsed: &IncomingMessage,
    clients: &Clients,
    rooms: &Rooms,
) {
    let Some(name) = parsed
        .payload
        .as_ref()
        .and_then(|p| p.get("user_name"))
        .and_then(|v| v.as_str())
        .and_then(sanitize_name)
    else {
        return;
    };
    update_self(client_id, clients, rooms, |client| {
        let changed = client.user_name != name;
        client.user_name = name;
        changed
    })
    .await;
}

/// `client_status`: the participant reports its own playback status.
pub(in crate::ws) async fn handle_client_status(
    client_id: &str,
    parsed: &IncomingMessage,
    clients: &Clients,
    rooms: &Rooms,
) {
    let Some(status) = parsed
        .payload
        .as_ref()
        .and_then(|p| p.get("status"))
        .and_then(|v| v.as_str())
        .filter(|s| STATUSES.contains(s))
    else {
        return;
    };
    update_self(client_id, clients, rooms, |client| {
        let changed = client.status.as_deref() != Some(status);
        client.status = Some(status.to_string());
        changed
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_helpers;
    use crate::types::ClientMessageType;

    fn message(payload: serde_json::Value) -> IncomingMessage {
        IncomingMessage {
            msg_type: ClientMessageType::SetName,
            room: Some("room-1".to_string()),
            client: None,
            payload: Some(payload),
            ts: 0,
            server_ts: None,
        }
    }

    #[tokio::test]
    async fn names_and_statuses_reach_the_room_once() {
        let clients = test_helpers::create_clients();
        let rooms = test_helpers::create_rooms();
        let mut rx = test_helpers::setup_room_with_host(
            &mut *clients.write().await,
            &mut *rooms.write().await,
            "host",
        );

        let name = message(serde_json::json!({ "user_name": " Alex " }));
        handle_set_name("host", &name, &clients, &rooms).await;
        let update = test_helpers::recv_msg(&mut rx).unwrap();
        assert_eq!(update.msg_type, "participants_update");
        let payload = update.payload.unwrap();
        assert_eq!(payload["participants"][0]["name"], "Alex");
        assert!(payload.get("joined").is_none());
        handle_set_name("host", &name, &clients, &rooms).await;
        assert!(test_helpers::recv_msg(&mut rx).is_none(), "unchanged");

        let status = message(serde_json::json!({ "status": "buffering" }));
        handle_client_status("host", &status, &clients, &rooms).await;
        let payload = test_helpers::recv_msg(&mut rx).unwrap().payload.unwrap();
        assert_eq!(payload["participants"][0]["status"], "buffering");
        let bogus = message(serde_json::json!({ "status": "<b>hi</b>" }));
        handle_client_status("host", &bogus, &clients, &rooms).await;
        assert!(test_helpers::recv_msg(&mut rx).is_none(), "not a status");
    }
}
