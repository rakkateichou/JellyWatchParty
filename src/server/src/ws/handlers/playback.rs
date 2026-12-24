use super::super::constants::{
    COMMAND_COOLDOWN_MS, MIN_STATE_UPDATE_INTERVAL_MS, PLAY_SCHEDULE_MS, POSITION_JITTER_THRESHOLD,
};
use super::super::pending_play::{all_ready, release_pending_play, schedule_pending_play};
use super::super::validation::{is_valid_media_id, is_valid_play_state, is_valid_position};
use crate::messaging::{broadcast_room_list, deliver};
use crate::types::{
    ClientMessageType, ClientSender, Clients, IncomingMessage, OutboundMessage, PendingPlay, Room,
    Rooms,
};
use crate::utils::now_ms;

fn valid_audio_stream_index(payload: &serde_json::Value) -> Option<i64> {
    payload
        .get("audio_stream_index")
        .and_then(|value| value.as_i64())
        .filter(|index| (0..=10_000).contains(index))
}

fn valid_subtitle_stream_index(payload: &serde_json::Value) -> Option<i64> {
    payload
        .get("subtitle_stream_index")
        .and_then(|value| value.as_i64())
        .filter(|index| (-1..=10_000).contains(index))
}

fn track_selection_changed(room: &Room, payload: &serde_json::Value) -> bool {
    valid_audio_stream_index(payload)
        .is_some_and(|index| room.state.audio_stream_index != Some(index))
        || valid_subtitle_stream_index(payload)
            .is_some_and(|index| room.state.subtitle_stream_index != Some(index))
}

fn apply_track_selection(room: &mut Room, payload: &serde_json::Value) {
    if let Some(index) = valid_audio_stream_index(payload) {
        room.state.audio_stream_index = Some(index);
    }
    if let Some(index) = valid_subtitle_stream_index(payload) {
        room.state.subtitle_stream_index = Some(index);
    }
}

fn handle_play_not_ready(
    room: &mut Room,
    position: f64,
    current_ts: u64,
    request_id: Option<String>,
) -> Option<(String, u64)> {
    room.state.position = position;
    if let Some(pending) = room.pending_play.as_mut() {
        pending.position = position;
        pending.request_id = request_id;
        None
    } else {
        room.pending_play = Some(PendingPlay {
            position,
            created_at: current_ts,
            request_id,
        });
        room.last_state_ts = current_ts;
        Some((room.room_id.clone(), current_ts))
    }
}

fn absorb_during_pending(
    room: &mut Room,
    parsed: &IncomingMessage,
    action: Option<&str>,
    current_ts: u64,
) -> bool {
    if room.pending_play.is_none() {
        return false;
    }
    let is_player_event = parsed.msg_type == ClientMessageType::PlayerEvent;

    if is_player_event && action == Some("pause") {
        return false;
    }

    if let Some(payload) = parsed.payload.as_ref() {
        apply_track_selection(room, payload);
    }

    let position = parsed
        .payload
        .as_ref()
        .and_then(|p| p.get("position"))
        .and_then(|v| v.as_f64())
        .filter(|pos| is_valid_position(*pos))
        .unwrap_or(room.state.position);
    room.state.position = position;
    if let Some(pending) = room.pending_play.as_mut() {
        pending.position = position;
    }
    room.last_state_ts = current_ts;
    true
}

fn should_process_state_update(room: &Room, payload: &serde_json::Value, current_ts: u64) -> bool {
    let media_changed = payload
        .get("media_id")
        .and_then(|v| v.as_str())
        .filter(|id| is_valid_media_id(id))
        .map(|id| room.media_id.as_deref() != Some(id))
        .unwrap_or(false);
    if media_changed {
        return true;
    }
    if track_selection_changed(room, payload) {
        return true;
    }

    let new_pos = payload
        .get("position")
        .and_then(|v| v.as_f64())
        .unwrap_or(room.state.position);
    let new_play_state = payload
        .get("play_state")
        .and_then(|v| v.as_str())
        .unwrap_or(&room.state.play_state);

    if new_play_state != room.state.play_state {
        return true;
    }

    let pos_diff = new_pos - room.state.position;
    let in_command_cooldown = room.last_command_ts > 0
        && current_ts.saturating_sub(room.last_command_ts) < COMMAND_COOLDOWN_MS;
    // A scheduled Play dates the room state in the future, so never subtract raw.
    let too_frequent = current_ts.saturating_sub(room.last_state_ts) < MIN_STATE_UPDATE_INTERVAL_MS;
    let small_backward_jitter = (-2.0..-POSITION_JITTER_THRESHOLD).contains(&pos_diff);
    let small_forward_jitter = (0.0..POSITION_JITTER_THRESHOLD).contains(&pos_diff);

    !(in_command_cooldown || too_frequent || small_backward_jitter || small_forward_jitter)
}

fn apply_state_changes(
    room: &mut Room,
    parsed: &mut IncomingMessage,
    action: Option<&str>,
    current_ts: u64,
) {
    if let Some(payload) = &parsed.payload {
        apply_track_selection(room, payload);
        if let Some(media_id) = payload
            .get("media_id")
            .and_then(|v| v.as_str())
            .filter(|id| is_valid_media_id(id))
        {
            room.media_id = Some(media_id.to_string());
        }
        if let Some(pos) = payload.get("position").and_then(|v| v.as_f64()) {
            if is_valid_position(pos) {
                room.state.position = pos;
            }
        }
        if let Some(st) = payload.get("play_state").and_then(|v| v.as_str()) {
            if is_valid_play_state(st) {
                room.state.play_state = st.to_string();
            }
        }
        if parsed.msg_type == ClientMessageType::PlayerEvent {
            if let Some(action) = action {
                if action == "play" {
                    room.state.play_state = "playing".to_string();
                }
                if action == "pause" || action == "buffering" {
                    room.state.play_state = "paused".to_string();
                }
            }
        }
    }
    room.last_state_ts = current_ts;

    if parsed.msg_type == ClientMessageType::PlayerEvent {
        room.last_command_ts = current_ts;
        if action == Some("play") {
            // Coordinated play holds every participant, including the host, on
            // this exact position until the shared future timestamp.
            let target_server_ts = current_ts + PLAY_SCHEDULE_MS;
            if let Some(payload) = parsed.payload.as_mut() {
                payload["target_server_ts"] = serde_json::json!(target_server_ts);
                payload["sample_server_ts"] = serde_json::json!(target_server_ts);
                payload["coordinated"] = serde_json::json!(true);
            }
            parsed.server_ts = Some(target_server_ts);
        } else {
            // Pause, seek and buffering controls are applied immediately.
            parsed.server_ts = Some(current_ts);
        }
    } else {
        parsed.server_ts = Some(current_ts);
    }
}

pub(in crate::ws) async fn handle_playback(
    client_id: &str,
    mut parsed: IncomingMessage,
    clients: &Clients,
    rooms: &Rooms,
) {
    let Some(ref room_id) = parsed.room else {
        return;
    };

    let mut pending_schedule: Option<(String, u64)> = None;
    let mut immediate_schedule: Option<(String, u64)> = None;
    let mut title_changed = false;
    let broadcast_data: Option<(Vec<ClientSender>, String)> = 'broadcast: {
        let mut locked_rooms = rooms.write().await;
        let locked_clients = clients.read().await;

        let Some(room) = locked_rooms.get_mut(room_id) else {
            break 'broadcast None;
        };
        if room.host_id != client_id {
            break 'broadcast None;
        }

        let current_ts = now_ms();
        let is_player_event = parsed.msg_type == ClientMessageType::PlayerEvent;
        let action: Option<String> = if is_player_event {
            parsed
                .payload
                .as_ref()
                .and_then(|p| p.get("action"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
        } else {
            None
        };

        // A room survives episode boundaries. When the host's Jellyfin player
        // advances to another episode, the media id travels with the normal
        // playback update. Store it for current followers and late joiners,
        // and require followers to report ready for the new item again.
        let incoming_media_id = parsed
            .payload
            .as_ref()
            .and_then(|p| p.get("media_id"))
            .and_then(|v| v.as_str())
            .filter(|id| is_valid_media_id(id))
            .map(str::to_string);
        let media_changed = incoming_media_id
            .as_deref()
            .map(|id| room.media_id.as_deref() != Some(id))
            .unwrap_or(false);
        if media_changed {
            title_changed = true;
            // Record the new item before the ready gate below. Previously a
            // first Play event could be held while the room still had no
            // media id, leaving guests in an indefinitely loading player.
            room.media_id = incoming_media_id.clone();
            room.state.play_state = "paused".to_string();
            room.state.audio_stream_index = None;
            room.state.subtitle_stream_index = None;
            room.pending_play = None;
            room.ready_clients.clear();
            room.ready_clients.insert(client_id.to_string());
        }

        if is_player_event && action.as_deref() == Some("pause") {
            room.pending_play = None;
        }

        if is_player_event && action.as_deref() == Some("play") {
            if let Some(payload) = parsed.payload.as_ref() {
                apply_track_selection(room, payload);
            }
            let position = parsed
                .payload
                .as_ref()
                .and_then(|p| p.get("position"))
                .and_then(|v| v.as_f64())
                .filter(|pos| is_valid_position(*pos))
                .unwrap_or(room.state.position);
            let everyone_ready = all_ready(room);
            let request_id = parsed
                .payload
                .as_ref()
                .and_then(|p| p.get("request_id"))
                .and_then(|v| v.as_str())
                .filter(|id| !id.is_empty() && id.len() <= 128)
                .map(str::to_owned);
            if let Some(schedule) = handle_play_not_ready(room, position, current_ts, request_id) {
                if everyone_ready {
                    immediate_schedule = Some(schedule);
                } else {
                    pending_schedule = Some(schedule);
                }
            }
            if media_changed {
                // Tell followers what to load while Play waits for their
                // `ready` acknowledgement. The eventual scheduled Play is
                // broadcast once everyone can actually render the item.
                let media_update = IncomingMessage {
                    msg_type: ClientMessageType::StateUpdate,
                    room: parsed.room.clone(),
                    client: parsed.client.clone(),
                    payload: Some(serde_json::json!({
                        "position": position,
                        "play_state": "paused",
                        "media_id": incoming_media_id,
                        "audio_stream_index": room.state.audio_stream_index,
                        "subtitle_stream_index": room.state.subtitle_stream_index,
                    })),
                    ts: parsed.ts,
                    server_ts: Some(current_ts),
                };
                let senders: Vec<_> = room
                    .clients
                    .iter()
                    .filter(|id| *id != client_id)
                    .filter_map(|id| locked_clients.get(id).map(|c| c.sender.clone()))
                    .collect();
                match serde_json::to_string(&media_update) {
                    Ok(json) => break 'broadcast Some((senders, json)),
                    Err(e) => {
                        log::error!("Failed to serialize media change: {}", e);
                        break 'broadcast None;
                    }
                }
            }
            break 'broadcast None;
        }

        if absorb_during_pending(room, &parsed, action.as_deref(), current_ts) {
            break 'broadcast None;
        }

        if parsed.msg_type == ClientMessageType::StateUpdate && !media_changed {
            let should_process = parsed
                .payload
                .as_ref()
                .map(|p| should_process_state_update(room, p, current_ts))
                .unwrap_or(true);
            if !should_process {
                break 'broadcast None;
            }
        }

        apply_state_changes(room, &mut parsed, action.as_deref(), current_ts);

        let senders: Vec<_> = room
            .clients
            .iter()
            .filter(|id| *id != client_id)
            .filter_map(|id| locked_clients.get(id).map(|c| c.sender.clone()))
            .collect();

        match serde_json::to_string(&parsed) {
            Ok(json) => break 'broadcast Some((senders, json)),
            Err(e) => {
                log::error!("Failed to serialize message: {}", e);
                break 'broadcast None;
            }
        }
    };

    if let Some((senders, json)) = broadcast_data {
        let message = OutboundMessage::text(json);
        for sender in senders {
            deliver(&sender, message.clone(), "player event");
        }
    }
    if title_changed {
        // The lobby shows what each room is watching.
        broadcast_room_list(clients, rooms).await;
    }
    if let Some((room_id, created_at)) = immediate_schedule {
        release_pending_play(&room_id, created_at, clients, rooms).await;
    }
    if let Some((room_id, created_at)) = pending_schedule {
        schedule_pending_play(room_id, created_at, clients.clone(), rooms.clone());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_helpers;

    #[test]
    fn should_process_state_update_play_state_change() {
        let room = test_helpers::create_room("r1", "host");
        let payload = serde_json::json!({ "position": 0.0, "play_state": "playing" });
        assert!(should_process_state_update(&room, &payload, now_ms()));
    }

    #[test]
    fn should_process_state_update_during_cooldown() {
        let mut room = test_helpers::create_room("r1", "host");
        let now = now_ms();
        room.last_command_ts = now; // Just issued a command
        room.last_state_ts = now;
        let payload = serde_json::json!({ "position": 0.1, "play_state": "paused" });
        assert!(!should_process_state_update(&room, &payload, now + 100));
    }

    #[test]
    fn should_process_state_update_jitter() {
        let mut room = test_helpers::create_room("r1", "host");
        room.state.position = 10.0;
        room.last_state_ts = 0;
        let payload = serde_json::json!({ "position": 10.2, "play_state": "paused" });
        // 0.2 < POSITION_JITTER_THRESHOLD (0.5), should be filtered
        assert!(!should_process_state_update(&room, &payload, now_ms()));
    }

    #[test]
    fn should_process_state_update_significant_move() {
        let mut room = test_helpers::create_room("r1", "host");
        room.state.position = 10.0;
        room.last_state_ts = 0;
        let payload = serde_json::json!({ "position": 15.0, "play_state": "paused" });
        assert!(should_process_state_update(&room, &payload, now_ms()));
    }

    #[test]
    fn should_process_state_update_media_change_even_during_cooldown() {
        let mut room = test_helpers::create_room("r1", "host");
        room.media_id = Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string());
        let now = now_ms();
        room.last_command_ts = now;
        room.last_state_ts = now;
        let payload = serde_json::json!({
            "position": 0.0,
            "play_state": "playing",
            "media_id": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        });
        assert!(should_process_state_update(&room, &payload, now + 100));
    }

    #[test]
    fn should_process_track_snapshot_change_even_during_cooldown() {
        let mut room = test_helpers::create_room("r1", "host");
        room.state.audio_stream_index = Some(0);
        room.state.subtitle_stream_index = Some(-1);
        let now = now_ms();
        room.last_command_ts = now;
        room.last_state_ts = now;
        let payload = serde_json::json!({
            "position": 0.0,
            "play_state": "paused",
            "audio_stream_index": 2,
            "subtitle_stream_index": 4
        });
        assert!(should_process_state_update(&room, &payload, now + 100));
    }

    #[test]
    fn absorb_during_pending_state_update() {
        let mut room = test_helpers::create_room("r1", "host");
        room.pending_play = Some(PendingPlay {
            position: 5.0,
            created_at: now_ms(),
            request_id: None,
        });
        let parsed = IncomingMessage {
            msg_type: ClientMessageType::StateUpdate,
            room: Some("r1".to_string()),
            client: None,
            payload: Some(serde_json::json!({ "position": 6.0 })),
            ts: 0,
            server_ts: None,
        };
        assert!(absorb_during_pending(&mut room, &parsed, None, now_ms()));
    }

    #[test]
    fn absorb_during_pending_pause_not_absorbed() {
        let mut room = test_helpers::create_room("r1", "host");
        room.pending_play = Some(PendingPlay {
            position: 5.0,
            created_at: now_ms(),
            request_id: None,
        });
        let parsed = IncomingMessage {
            msg_type: ClientMessageType::PlayerEvent,
            room: Some("r1".to_string()),
            client: None,
            payload: Some(serde_json::json!({ "action": "pause" })),
            ts: 0,
            server_ts: None,
        };
        assert!(!absorb_during_pending(
            &mut room,
            &parsed,
            Some("pause"),
            now_ms()
        ));
    }

    #[test]
    fn absorb_no_pending() {
        let mut room = test_helpers::create_room("r1", "host");
        let parsed = IncomingMessage {
            msg_type: ClientMessageType::StateUpdate,
            room: Some("r1".to_string()),
            client: None,
            payload: Some(serde_json::json!({ "position": 6.0 })),
            ts: 0,
            server_ts: None,
        };
        assert!(!absorb_during_pending(&mut room, &parsed, None, now_ms()));
    }

    #[test]
    fn handle_play_not_ready_creates_pending() {
        let mut room = test_helpers::create_room("r1", "host");
        assert!(room.pending_play.is_none());
        let result = handle_play_not_ready(&mut room, 10.0, now_ms(), Some("first".to_owned()));
        assert!(result.is_some());
        assert!(room.pending_play.is_some());
        assert_eq!(
            room.pending_play.as_ref().unwrap().request_id.as_deref(),
            Some("first")
        );
        assert!((room.pending_play.as_ref().unwrap().position - 10.0).abs() < f64::EPSILON);
    }

    #[test]
    fn handle_play_not_ready_existing_pending() {
        let mut room = test_helpers::create_room("r1", "host");
        room.pending_play = Some(PendingPlay {
            position: 5.0,
            created_at: now_ms(),
            request_id: None,
        });
        let result = handle_play_not_ready(&mut room, 15.0, now_ms(), Some("newer".to_owned()));
        assert!(result.is_none()); // Returns None when pending already exists
        assert_eq!(
            room.pending_play.as_ref().unwrap().request_id.as_deref(),
            Some("newer")
        );
        assert!((room.pending_play.as_ref().unwrap().position - 15.0).abs() < f64::EPSILON);
    }

    #[test]
    fn apply_state_changes_updates_room() {
        let mut room = test_helpers::create_room("r1", "host");
        let mut parsed = IncomingMessage {
            msg_type: ClientMessageType::StateUpdate,
            room: Some("r1".to_string()),
            client: None,
            payload: Some(serde_json::json!({
                "position": 42.0,
                "play_state": "playing",
                "media_id": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                "audio_stream_index": 2,
                "subtitle_stream_index": -1
            })),
            ts: 0,
            server_ts: None,
        };
        let now = now_ms();
        apply_state_changes(&mut room, &mut parsed, None, now);
        assert!((room.state.position - 42.0).abs() < f64::EPSILON);
        assert_eq!(room.state.play_state, "playing");
        assert_eq!(
            room.media_id.as_deref(),
            Some("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
        );
        assert_eq!(room.last_state_ts, now);
        assert_eq!(room.state.audio_stream_index, Some(2));
        assert_eq!(room.state.subtitle_stream_index, Some(-1));
    }

    #[test]
    fn apply_state_changes_player_event_play() {
        let mut room = test_helpers::create_room("r1", "host");
        let mut parsed = IncomingMessage {
            msg_type: ClientMessageType::PlayerEvent,
            room: Some("r1".to_string()),
            client: None,
            payload: Some(serde_json::json!({ "action": "play", "position": 10.0 })),
            ts: 0,
            server_ts: None,
        };
        let now = now_ms();
        apply_state_changes(&mut room, &mut parsed, Some("play"), now);
        assert_eq!(room.state.play_state, "playing");
        assert_eq!(room.last_command_ts, now);
        let target_ts = parsed.server_ts.expect("scheduled server timestamp");
        assert_eq!(target_ts, now + PLAY_SCHEDULE_MS);
        let payload = parsed.payload.expect("play payload");
        assert_eq!(payload["target_server_ts"], target_ts);
        assert_eq!(payload["sample_server_ts"], target_ts);
        assert_eq!(payload["coordinated"], true);
        assert!((payload["position"].as_f64().unwrap() - 10.0).abs() < f64::EPSILON);
        // Both the room and outgoing command retain the frame sampled now.
        assert!((room.state.position - 10.0).abs() < f64::EPSILON);
    }

    #[test]
    fn apply_state_changes_pause_is_immediate_and_unadvanced() {
        let mut room = test_helpers::create_room("r1", "host");
        let mut parsed = IncomingMessage {
            msg_type: ClientMessageType::PlayerEvent,
            room: Some("r1".to_string()),
            client: None,
            payload: Some(serde_json::json!({ "action": "pause", "position": 10.0 })),
            ts: 0,
            server_ts: None,
        };
        let now = now_ms();
        apply_state_changes(&mut room, &mut parsed, Some("pause"), now);

        assert_eq!(parsed.server_ts, Some(now));
        assert_eq!(parsed.payload.unwrap()["position"], 10.0);
        assert_eq!(room.state.play_state, "paused");
    }

    #[tokio::test]
    async fn ready_room_schedules_the_same_frame_for_host_and_guest() {
        let clients = test_helpers::create_clients();
        let rooms = test_helpers::create_rooms();
        let (host, mut host_rx) = test_helpers::create_client_with_rx("uh", "Host", true);
        let (guest, mut guest_rx) = test_helpers::create_client_with_rx("ug", "Guest", true);
        let media_id = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

        {
            let mut locked_clients = clients.write().await;
            locked_clients.insert("host".to_string(), host);
            locked_clients.insert("guest".to_string(), guest);
        }
        {
            let mut locked_rooms = rooms.write().await;
            let mut room = test_helpers::create_room("room-1", "host");
            room.clients.push("guest".to_string());
            room.ready_clients.insert("guest".to_string());
            room.media_id = Some(media_id.to_string());
            room.state.position = 42.0;
            room.state.play_state = "paused".to_string();
            locked_rooms.insert("room-1".to_string(), room);
        }

        handle_playback(
            "host",
            IncomingMessage {
                msg_type: ClientMessageType::PlayerEvent,
                room: Some("room-1".to_string()),
                client: Some("host".to_string()),
                payload: Some(serde_json::json!({
                    "action": "play",
                    "position": 42.0,
                    "play_state": "playing",
                    "media_id": media_id,
                })),
                ts: 1,
                server_ts: None,
            },
            &clients,
            &rooms,
        )
        .await;

        for message in [
            test_helpers::recv_msg(&mut host_rx).expect("host scheduled play"),
            test_helpers::recv_msg(&mut guest_rx).expect("guest scheduled play"),
        ] {
            assert_eq!(message.msg_type, "player_event");
            let payload = message.payload.expect("scheduled play payload");
            assert_eq!(payload["coordinated"], true);
            assert!((payload["position"].as_f64().unwrap() - 42.0).abs() < f64::EPSILON);
        }

        let locked_rooms = rooms.read().await;
        assert!(locked_rooms.get("room-1").unwrap().pending_play.is_none());
    }

    #[tokio::test]
    async fn first_play_announces_media_before_waiting_for_guest() {
        let clients = test_helpers::create_clients();
        let rooms = test_helpers::create_rooms();
        let (host, mut host_rx) = test_helpers::create_client_with_rx("uh", "Host", true);
        let (guest, mut guest_rx) = test_helpers::create_client_with_rx("ug", "Guest", true);

        {
            let mut locked_clients = clients.write().await;
            locked_clients.insert("host".to_string(), host);
            locked_clients.insert("guest".to_string(), guest);
        }
        {
            let mut locked_rooms = rooms.write().await;
            let mut room = test_helpers::create_room("room-1", "host");
            room.clients.push("guest".to_string());
            locked_rooms.insert("room-1".to_string(), room);
        }

        handle_playback(
            "host",
            IncomingMessage {
                msg_type: ClientMessageType::PlayerEvent,
                room: Some("room-1".to_string()),
                client: Some("host".to_string()),
                payload: Some(serde_json::json!({
                    "action": "play",
                    "position": 0.0,
                    "play_state": "playing",
                    "media_id": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                })),
                ts: 1,
                server_ts: None,
            },
            &clients,
            &rooms,
        )
        .await;

        // The host hears nothing back about playback, only the lobby's new title.
        let lobby = test_helpers::recv_msg(&mut host_rx).unwrap();
        assert_eq!(lobby.msg_type, "room_list");
        assert_eq!(
            lobby.payload.unwrap()[0]["media_id"],
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        );
        assert!(test_helpers::recv_msg(&mut host_rx).is_none());
        let update = test_helpers::recv_msg(&mut guest_rx).expect("guest media update");
        assert_eq!(update.msg_type, "state_update");
        let payload = update.payload.expect("media update payload");
        assert_eq!(payload["media_id"], "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
        assert_eq!(payload["play_state"], "paused");

        let locked_rooms = rooms.read().await;
        let room = locked_rooms.get("room-1").unwrap();
        assert_eq!(
            room.media_id.as_deref(),
            Some("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
        );
        assert_eq!(room.state.play_state, "paused");
        assert!(room.pending_play.is_some());
    }

    #[tokio::test]
    async fn changing_paused_title_at_zero_bypasses_the_same_position_filter() {
        let clients = test_helpers::create_clients();
        let rooms = test_helpers::create_rooms();
        let (host, _host_rx) = test_helpers::create_client_with_rx("owner", "Owner", true);
        let (guest, mut guest_rx) = test_helpers::create_client_with_rx("guest", "Guest", true);
        clients.write().await.insert("host".into(), host);
        clients.write().await.insert("guest".into(), guest);
        let mut room = test_helpers::create_room("room-1", "host");
        room.clients.push("guest".into());
        room.media_id = Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into());
        room.last_command_ts = now_ms();
        rooms.write().await.insert("room-1".into(), room);
        handle_playback("host", IncomingMessage {
            msg_type: ClientMessageType::StateUpdate, room: Some("room-1".into()), client: None,
            payload: Some(serde_json::json!({"position":0,"play_state":"paused","media_id":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"})),
            ts: now_ms(), server_ts: None,
        }, &clients, &rooms).await;
        let update = test_helpers::recv_msg(&mut guest_rx)
            .expect("new title must reach guest even at the same timestamp");
        assert_eq!(
            update.payload.unwrap()["media_id"],
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        );
    }
}
