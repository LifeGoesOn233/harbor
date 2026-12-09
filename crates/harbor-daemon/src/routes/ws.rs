use axum::extract::State;
use axum::extract::ws::WebSocketUpgrade;
use axum::response::IntoResponse;

use crate::state::AppState;
use crate::transport::ws::serve_ws;

pub(super) async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
) -> impl IntoResponse {
    let core = state.local_core.clone();
    ws.on_upgrade(move |socket| serve_ws(socket, core, Some(state)))
}
