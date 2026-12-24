use crate::types::{Client, Clients, Rooms};
use crate::utils::now_ms;
use log::{info, warn};
use std::time::Duration;
use tokio::sync::oneshot;

const SILENT_CHECK_INTERVAL_SECS: u64 = 30;
/// How long an open socket may stay silent before its client counts as gone.
/// Clients ping every 30 s, but browsers stretch a background tab's timers to
/// a minute or more, so someone who merely switched tabs must fit well inside.
const SILENT_TIMEOUT_MS: u64 = 150_000;
const DORMANT_ROOM_CHECK_INTERVAL_SECS: u64 = 300;
const DORMANT_ROOM_TTL_MS: u64 = 6 * 60 * 60 * 1000;

fn is_silent(client: &Client, now: u64) -> bool {
    // `last_seen` can be newer than `now` (it was read before the lock) and
    // the clock can step back: a plain subtraction would wrap around and
    // throw out someone who is very much here.
    now.saturating_sub(client.last_seen) > SILENT_TIMEOUT_MS
}

/// Removes clients whose socket still looks open but went silent, such as a
/// laptop that lost its network. Ended sockets have their own grace timer.
async fn evict_silent_clients(clients: &Clients, rooms: &Rooms) {
    let now = now_ms();
    let silent: Vec<String> = clients
        .read()
        .await
        .iter()
        .filter(|(_, c)| !c.sender.is_closed() && is_silent(c, now))
        .map(|(id, _)| id.clone())
        .collect();
    for id in silent {
        if crate::room::disconnect_if(&id, clients, rooms, |c| is_silent(c, now_ms())).await {
            warn!("Client {} went silent and was removed", id);
        }
    }
}

pub fn spawn_silent_client_cleanup(clients: Clients, rooms: Rooms) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(SILENT_CHECK_INTERVAL_SECS)).await;
            evict_silent_clients(&clients, &rooms).await;
        }
    });
}

pub fn spawn_dormant_room_cleanup(rooms: Rooms) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(DORMANT_ROOM_CHECK_INTERVAL_SECS)).await;
            let now = now_ms();
            let mut locked_rooms = rooms.write().await;
            locked_rooms.retain(|room_id, room| {
                let expired = room.clients.is_empty()
                    && room
                        .dormant_since
                        .is_some_and(|since| now.saturating_sub(since) > DORMANT_ROOM_TTL_MS);
                if expired {
                    info!("Pruning expired dormant room {}", room_id);
                }
                !expired
            });
        }
    });
}

pub fn setup_shutdown_signal() -> oneshot::Receiver<()> {
    let (tx, rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{signal, SignalKind};
            let mut sigterm =
                signal(SignalKind::terminate()).expect("Failed to register SIGTERM handler");
            let mut sigint =
                signal(SignalKind::interrupt()).expect("Failed to register SIGINT handler");
            tokio::select! {
                _ = sigterm.recv() => info!("Received SIGTERM, initiating graceful shutdown..."),
                _ = sigint.recv() => info!("Received SIGINT, initiating graceful shutdown..."),
            }
        }
        #[cfg(not(unix))]
        {
            tokio::signal::ctrl_c()
                .await
                .expect("Failed to listen for Ctrl+C");
            info!("Received Ctrl+C, initiating graceful shutdown...");
        }
        let _ = tx.send(());
    });
    rx
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_helpers;

    #[tokio::test]
    async fn background_tabs_keep_their_seat_and_dead_ones_lose_it() {
        let clients = test_helpers::create_clients();
        let rooms = test_helpers::create_rooms();
        let _rx = test_helpers::setup_room_with_host(
            &mut *clients.write().await,
            &mut *rooms.write().await,
            "host",
        );
        let set_seen = |ts: u64| {
            let clients = clients.clone();
            async move { clients.write().await.get_mut("host").unwrap().last_seen = ts }
        };

        // Pinged 70 s ago (a throttled background tab), then a clock that
        // reads slightly ahead of ours: both are still here.
        for seen in [now_ms() - 70_000, now_ms() + 5_000] {
            set_seen(seen).await;
            evict_silent_clients(&clients, &rooms).await;
            assert_eq!(rooms.read().await["room-1"].clients, ["host"]);
        }

        set_seen(now_ms() - SILENT_TIMEOUT_MS - 1).await;
        evict_silent_clients(&clients, &rooms).await;
        assert!(clients.read().await.is_empty());
        assert!(rooms.read().await["room-1"].clients.is_empty());
    }
}
