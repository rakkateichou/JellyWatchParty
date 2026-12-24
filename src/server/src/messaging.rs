use crate::types::{Client, ClientSender, Clients, OutboundMessage, Room, Rooms, WsMessage};
use crate::utils::now_ms;
use std::collections::HashMap;

/// Queues a frame for one client. A closed channel is a client inside its
/// reconnect grace period, which is routine; only a full buffer is worth a warning.
pub fn deliver(sender: &ClientSender, message: OutboundMessage, what: &str) {
    use tokio::sync::mpsc::error::TrySendError;
    match sender.try_send(message) {
        Ok(()) => {}
        Err(TrySendError::Closed(_)) => log::debug!("Skipped {}: client is reconnecting", what),
        Err(TrySendError::Full(_)) => log::warn!("Dropped {}: client buffer is full", what),
    }
}

/// Everyone in the room, in join order.
pub fn build_participants(room: &Room, clients: &HashMap<String, Client>) -> serde_json::Value {
    room.clients
        .iter()
        .map(|id| {
            let client = clients.get(id);
            serde_json::json!({
                "id": id,
                "name": client.map(|c| c.user_name.as_str()).unwrap_or(""),
                "is_host": *id == room.host_id,
                "status": client.and_then(|c| c.status.as_deref()),
            })
        })
        .collect()
}

/// Tells the whole room who is in it. `joined` names a participant who just
/// arrived; reconnects, renames and status changes pass `None`.
pub fn broadcast_participants(
    room: &Room,
    clients: &HashMap<String, Client>,
    joined: Option<&str>,
    exclude: Option<&str>,
) {
    let mut payload = serde_json::json!({
        "participant_count": room.clients.len(),
        "host_id": room.host_id,
        "peer_ids": room.clients,
        "participants": build_participants(room, clients),
    });
    if let Some(id) = joined {
        payload["joined"] = serde_json::json!({
            "id": id,
            "name": clients.get(id).map(|c| c.user_name.as_str()).unwrap_or(""),
        });
    }
    let msg = WsMessage {
        msg_type: "participants_update".to_string(),
        room: Some(room.room_id.clone()),
        client: None,
        payload: Some(payload),
        ts: now_ms(),
        server_ts: Some(now_ms()),
    };
    broadcast_to_room(room, clients, &msg, exclude);
}

/// Builds the payload shared by every place a client needs to be told (or
/// reminded) of a room's full state: initial create, join, and reattach
/// after a dropped-connection reconnect.
pub fn build_room_state_payload(
    room: &Room,
    clients: &HashMap<String, Client>,
    is_owner: bool,
) -> serde_json::Value {
    let chat_history: Vec<serde_json::Value> = room
        .chat_history
        .iter()
        .map(|entry| serde_json::json!(entry))
        .collect();
    serde_json::json!({
        "name": room.name,
        "host_id": room.host_id,
        "peer_ids": room.clients,
        "state": room.state,
        "participant_count": room.clients.len(),
        "participants": build_participants(room, clients),
        "is_owner": is_owner,
        "media_id": room.media_id,
        "state_server_ts": room.last_state_ts,
        "chat_history": chat_history,
        "invite_url": room.invite_url,
    })
}

fn build_room_list_msg(rooms: &HashMap<String, Room>) -> WsMessage {
    let list: Vec<serde_json::Value> = rooms
        .values()
        .filter(|r| !r.clients.is_empty())
        .map(|r| {
            serde_json::json!({
                "id": r.room_id,
                "name": r.name,
                "count": r.clients.len(),
                "media_id": r.media_id,
            })
        })
        .collect();
    WsMessage {
        msg_type: "room_list".to_string(),
        room: None,
        client: None,
        payload: Some(serde_json::json!(list)),
        ts: now_ms(),
        server_ts: Some(now_ms()),
    }
}

pub async fn send_room_list(client_id: &str, clients: &Clients, rooms: &Rooms) {
    let locked_rooms = rooms.read().await;
    let msg = build_room_list_msg(&locked_rooms);
    let locked_clients = clients.read().await;
    if locked_clients
        .get(client_id)
        .is_some_and(|client| client.authenticated)
    {
        send_to_client(client_id, &locked_clients, &msg);
    }
}

pub async fn broadcast_room_list(clients: &Clients, rooms: &Rooms) {
    let json = {
        let locked_rooms = rooms.read().await;
        let msg = build_room_list_msg(&locked_rooms);
        match serde_json::to_string(&msg) {
            Ok(j) => j,
            Err(e) => {
                log::error!("Failed to serialize room list: {}", e);
                return;
            }
        }
    };
    let locked_clients = clients.read().await;
    let message = OutboundMessage::text(json);
    for client in locked_clients.values().filter(|c| c.authenticated) {
        deliver(&client.sender, message.clone(), "room list");
    }
}

pub fn send_to_client(client_id: &str, clients: &HashMap<String, Client>, msg: &WsMessage) {
    if let Some(client) = clients.get(client_id) {
        match serde_json::to_string(msg) {
            Ok(json) => deliver(&client.sender, OutboundMessage::text(json), &msg.msg_type),
            Err(e) => {
                log::error!(
                    "Failed to serialize message for client {}: {}",
                    client_id,
                    e
                );
            }
        }
    }
}

pub fn broadcast_to_room(
    room: &Room,
    clients: &HashMap<String, Client>,
    msg: &WsMessage,
    exclude: Option<&str>,
) {
    let json = match serde_json::to_string(msg) {
        Ok(j) => j,
        Err(e) => {
            log::error!(
                "Failed to serialize broadcast message for room {}: {}",
                room.room_id,
                e
            );
            return;
        }
    };
    let message = OutboundMessage::text(json);
    for client_id in &room.clients {
        if Some(client_id.as_str()) == exclude {
            continue;
        }
        if let Some(client) = clients.get(client_id) {
            deliver(&client.sender, message.clone(), &msg.msg_type);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_helpers;
    use crate::types::PlaybackState;
    use std::collections::{HashSet, VecDeque};

    #[test]
    fn room_list_omits_password_metadata() {
        let mut rooms = HashMap::new();
        rooms.insert("r1".to_string(), test_helpers::create_room("r1", "host1"));

        let msg = build_room_list_msg(&rooms);
        let list = msg.payload.unwrap();
        let entry = &list.as_array().unwrap()[0];
        assert!(entry.get("has_password").is_none());
        assert!(entry.get("password").is_none());
    }

    #[test]
    fn room_state_payload_includes_chat_history() {
        let mut room = test_helpers::create_room("r1", "host1");
        room.state.audio_stream_index = Some(2);
        room.state.subtitle_stream_index = Some(-1);
        room.chat_history.push_back(crate::types::ChatHistoryEntry {
            message_id: "message-1".to_string(),
            transport_id: Some("transport-1".to_string()),
            client_id: "host1".to_string(),
            username: "Host".to_string(),
            text: "hi".to_string(),
            server_ts: 123,
            reply_to: Some(crate::types::ChatReply {
                message_id: "earlier-message".to_string(),
                username: "Guest".to_string(),
                text: "hello".to_string(),
                unavailable: false,
            }),
        });

        let payload = build_room_state_payload(&room, &HashMap::new(), true);
        assert_eq!(payload.get("participant_count").unwrap(), 1);
        assert_eq!(payload["participants"][0]["is_host"], true);
        assert_eq!(payload.get("is_owner").unwrap(), true);
        assert_eq!(payload.get("state_server_ts").unwrap(), room.last_state_ts);
        assert_eq!(
            payload.get("peer_ids").unwrap().as_array().unwrap().len(),
            1
        );
        let history = payload.get("chat_history").unwrap().as_array().unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].get("text").unwrap(), "hi");
        assert_eq!(history[0]["message_id"], "message-1");
        assert_eq!(history[0]["_jwp_message_id"], "transport-1");
        assert_eq!(history[0]["reply_to"]["text"], "hello");
        assert_eq!(payload["state"]["audio_stream_index"], 2);
        assert_eq!(payload["state"]["subtitle_stream_index"], -1);
    }

    #[test]
    fn build_room_list_msg_empty() {
        let rooms = HashMap::new();
        let msg = build_room_list_msg(&rooms);
        assert_eq!(msg.msg_type, "room_list");
        let payload = msg.payload.unwrap();
        let list = payload.as_array().unwrap();
        assert!(list.is_empty());
    }

    #[test]
    fn dormant_rooms_are_hidden_from_room_list() {
        let mut rooms = HashMap::new();
        let mut room = test_helpers::create_room("r1", "host1");
        room.clients.clear();
        room.dormant_since = Some(123);
        rooms.insert("r1".to_string(), room);

        let msg = build_room_list_msg(&rooms);
        assert!(msg.payload.unwrap().as_array().unwrap().is_empty());
    }

    #[test]
    fn build_room_list_msg_multiple() {
        let mut rooms = HashMap::new();
        rooms.insert(
            "r1".to_string(),
            Room {
                room_id: "r1".to_string(),
                name: "Room 1".to_string(),
                host_id: "host1".to_string(),
                owner_user_id: "user1".to_string(),
                media_id: None,
                clients: vec!["a".to_string(), "b".to_string()],
                ready_clients: HashSet::new(),
                pending_play: None,
                state: PlaybackState {
                    position: 0.0,
                    play_state: "paused".to_string(),
                    audio_stream_index: None,
                    subtitle_stream_index: None,
                },
                last_state_ts: 0,
                last_command_ts: 0,
                chat_history: VecDeque::new(),
                invite_url: None,
                dormant_since: None,
            },
        );
        rooms.insert(
            "r2".to_string(),
            Room {
                room_id: "r2".to_string(),
                name: "Room 2".to_string(),
                host_id: "host2".to_string(),
                owner_user_id: "user2".to_string(),
                media_id: Some("abc".to_string()),
                clients: vec!["c".to_string()],
                ready_clients: HashSet::new(),
                pending_play: None,
                state: PlaybackState {
                    position: 10.0,
                    play_state: "playing".to_string(),
                    audio_stream_index: None,
                    subtitle_stream_index: None,
                },
                last_state_ts: 0,
                last_command_ts: 0,
                chat_history: VecDeque::new(),
                invite_url: None,
                dormant_since: None,
            },
        );
        let msg = build_room_list_msg(&rooms);
        let list = msg.payload.unwrap();
        let arr = list.as_array().unwrap();
        assert_eq!(arr.len(), 2);
    }

    #[test]
    fn send_to_client_success() {
        let (client, mut rx) = test_helpers::create_client_with_rx("user1", "User1", true);
        let mut clients = HashMap::new();
        clients.insert("c1".to_string(), client);
        let msg = WsMessage {
            msg_type: "test".to_string(),
            room: None,
            client: None,
            payload: None,
            ts: 0,
            server_ts: None,
        };
        send_to_client("c1", &clients, &msg);
        let received = test_helpers::recv_msg(&mut rx);
        assert!(received.is_some());
        assert_eq!(received.unwrap().msg_type, "test");
    }

    #[test]
    fn send_to_client_not_found() {
        let clients = HashMap::new();
        let msg = WsMessage {
            msg_type: "test".to_string(),
            room: None,
            client: None,
            payload: None,
            ts: 0,
            server_ts: None,
        };
        // Should not panic
        send_to_client("nonexistent", &clients, &msg);
    }

    #[test]
    fn broadcast_to_room_excludes_sender() {
        let (client_a, mut _rx_a) = test_helpers::create_client_with_rx("ua", "A", true);
        let (client_b, mut rx_b) = test_helpers::create_client_with_rx("ub", "B", true);
        let (client_c, mut rx_c) = test_helpers::create_client_with_rx("uc", "C", true);
        let mut clients = HashMap::new();
        clients.insert("a".to_string(), client_a);
        clients.insert("b".to_string(), client_b);
        clients.insert("c".to_string(), client_c);
        let mut room = test_helpers::create_room("room-1", "a");
        room.clients = vec!["a".to_string(), "b".to_string(), "c".to_string()];
        let msg = WsMessage {
            msg_type: "event".to_string(),
            room: None,
            client: None,
            payload: None,
            ts: 0,
            server_ts: None,
        };
        broadcast_to_room(&room, &clients, &msg, Some("a"));
        // a should NOT receive (excluded)
        assert!(_rx_a.try_recv().is_err());
        // b and c should receive
        assert!(test_helpers::recv_msg(&mut rx_b).is_some());
        assert!(test_helpers::recv_msg(&mut rx_c).is_some());
    }

    #[test]
    fn broadcast_to_room_no_exclude() {
        let (client_a, mut rx_a) = test_helpers::create_client_with_rx("ua", "A", true);
        let (client_b, mut rx_b) = test_helpers::create_client_with_rx("ub", "B", true);
        let mut clients = HashMap::new();
        clients.insert("a".to_string(), client_a);
        clients.insert("b".to_string(), client_b);
        let mut room = test_helpers::create_room("room-1", "a");
        room.clients = vec!["a".to_string(), "b".to_string()];
        let msg = WsMessage {
            msg_type: "event".to_string(),
            room: None,
            client: None,
            payload: None,
            ts: 0,
            server_ts: None,
        };
        broadcast_to_room(&room, &clients, &msg, None);
        assert!(test_helpers::recv_msg(&mut rx_a).is_some());
        assert!(test_helpers::recv_msg(&mut rx_b).is_some());
    }
}
