use futures::{SinkExt, StreamExt};
use reflexo_typst::debug_loc::DocumentPosition;
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};
use tinymist_std::error::IgnoreLogging;
use tokio::sync::{broadcast, mpsc};

use super::{
    editor::{ControlPlaneMessage, ControlPlaneResponse, EditorActorRequest},
    render::{RenderActorRequest, resolve_span_range, source_to_document_positions},
};
use crate::focus::{FocusRequest, FocusStore};
use crate::{
    CompileStatus, ViewerWindowStateMessage, WsMessage, actor::editor::DocToSrcJumpResolveRequest,
};

type FocusConnection = (
    FocusStoreHandle,
    Arc<parking_lot::RwLock<Option<Arc<dyn crate::CompileView>>>>,
);
type FocusStoreHandle = Arc<FocusStore>;
static NEXT_VIEWER_ID: AtomicU64 = AtomicU64::new(1);

// pub type CursorPosition = DocumentPosition;
pub type SrcToDocJumpInfo = DocumentPosition;

#[derive(Debug, Clone)]
pub enum WebviewActorRequest {
    ViewportPosition(DocumentPosition),
    SrcToDocJump(Vec<SrcToDocJumpInfo>),
    // CursorPosition(CursorPosition),
}

fn position_req(
    event: &'static str,
    DocumentPosition { page_no, x, y }: DocumentPosition,
) -> String {
    format!("{event},{page_no} {x} {y}")
}

fn positions_req(event: &'static str, positions: Vec<DocumentPosition>) -> String {
    format!("{event},")
        + &positions
            .iter()
            .map(|DocumentPosition { page_no, x, y }| format!("{page_no} {x} {y}"))
            .collect::<Vec<_>>()
            .join(",")
}

pub struct WebviewActor<'a, C> {
    webview_websocket_conn: std::pin::Pin<&'a mut C>,
    svg_receiver: mpsc::UnboundedReceiver<Vec<u8>>,
    mailbox: broadcast::Receiver<WebviewActorRequest>,

    broadcast_sender: broadcast::Sender<WebviewActorRequest>,
    editor_sender: mpsc::UnboundedSender<EditorActorRequest>,
    render_sender: broadcast::Sender<RenderActorRequest>,
    compile_status: tokio::sync::watch::Receiver<Option<CompileStatus>>,
    focus: Option<FocusConnection>,
    viewer_id: u64,
    flow_frames: Option<(
        Arc<crate::paged_flow::FlowFrames>,
        crate::paged_flow::CompileSnapshot,
    )>,
}

pub struct Channels {
    pub svg: (
        mpsc::UnboundedSender<Vec<u8>>,
        mpsc::UnboundedReceiver<Vec<u8>>,
    ),
}

impl<'a, C> WebviewActor<'a, C>
where
    C: futures::Sink<WsMessage, Error = reflexo_typst::Error>
        + futures::Stream<Item = Result<WsMessage, reflexo_typst::Error>>,
{
    pub fn set_up_channels() -> Channels {
        Channels {
            svg: mpsc::unbounded_channel(),
        }
    }
    pub fn new(
        websocket_conn: std::pin::Pin<&'a mut C>,
        svg_receiver: mpsc::UnboundedReceiver<Vec<u8>>,
        broadcast_sender: broadcast::Sender<WebviewActorRequest>,
        mailbox: (
            broadcast::Receiver<WebviewActorRequest>,
            tokio::sync::watch::Receiver<Option<CompileStatus>>,
        ),
        editor_sender: mpsc::UnboundedSender<EditorActorRequest>,
        render_sender: broadcast::Sender<RenderActorRequest>,
        focus: Option<FocusConnection>,
    ) -> Self {
        let (mailbox, compile_status) = mailbox;
        Self {
            webview_websocket_conn: websocket_conn,
            svg_receiver,
            mailbox,
            broadcast_sender,
            editor_sender,
            render_sender,
            compile_status,
            focus,
            viewer_id: NEXT_VIEWER_ID.fetch_add(1, Ordering::Relaxed),
            flow_frames: None,
        }
    }

    pub fn with_flow_frames(
        mut self,
        frames: Arc<crate::paged_flow::FlowFrames>,
        latest: crate::paged_flow::CompileSnapshot,
    ) -> Self {
        self.flow_frames = Some((frames, latest));
        self
    }

    async fn resolve_flow(&mut self, raw: &str) -> bool {
        use crate::paged_flow::FlowRequest;
        let Some(request) = FlowRequest::parse(raw) else {
            return true;
        };
        let Some((frames, latest)) = &self.flow_frames else {
            return true;
        };
        let frame = frames.current.read().clone();
        let matches = |frame: &crate::paged_flow::FlowFrame| {
            request.frame == frame.identity.frame
                && request.proof == frame.identity.proof
                && frames
                    .current
                    .read()
                    .as_ref()
                    .is_some_and(|newest| newest.identity.frame == request.frame)
                && latest
                    .read()
                    .as_ref()
                    .is_some_and(|view| Arc::ptr_eq(view, &frame.view))
                && matches!(
                    *self.compile_status.borrow(),
                    Some(CompileStatus::CompileSuccess)
                )
        };
        let result = frame
            .as_ref()
            .filter(|frame| matches(frame))
            .map(|frame| frame.resolve(&request.targets))
            .filter(|_| frame.as_ref().is_some_and(matches));
        let payload = serde_json::json!({
            "request": request.request, "frame": request.frame, "proof": request.proof, "results": result
        });
        self.send_message(
            WsMessage::Binary(format!("paged-flow,{payload}").into()),
            "ResolvePagedFlow",
        )
        .await
    }

    async fn send_message(&mut self, message: WsMessage, label: &'static str) -> bool {
        self.webview_websocket_conn
            .send(message)
            .await
            .log_error(label)
            .is_some()
    }

    async fn record_focus(&mut self, payload: &str) -> bool {
        let Some((store, view)) = self.focus.as_ref() else {
            return true;
        };
        let request = if payload.len() <= 48 * 1024 {
            serde_json::from_str::<FocusRequest>(payload)
                .ok()
                .filter(FocusRequest::is_valid)
        } else {
            None
        };
        let response = if let Some(request) = request {
            let store = store.clone();
            let view = view.read().clone();
            let viewer_id = self.viewer_id;
            match tokio::task::spawn_blocking(move || store.record(request, view, viewer_id)).await
            {
                Ok(Ok(snapshot)) => serde_json::json!({
                    "status": snapshot.status,
                    "sequence": snapshot.sequence,
                    "page": snapshot.position.map(|p| p.page_no),
                    "filepath": snapshot.source.as_ref().map(|s| &s.filepath),
                    "line": snapshot.source.as_ref().map(|s| s.line),
                    "column": snapshot.source.as_ref().map(|s| s.column),
                    "text_selected": snapshot.selection.is_some(),
                }),
                result => {
                    log::warn!("could not persist preview focus: {result:?}");
                    serde_json::json!({"status": "error"})
                }
            }
        } else {
            serde_json::json!({"status": "invalid"})
        };
        self.send_message(
            WsMessage::Binary(format!("focus,{response}").into()),
            "SendPreviewFocus",
        )
        .await
    }

    /// Desktop navigation uses the original Tinymist component range, scoped to
    /// this viewer and revision. It never writes mobile focus or memory files.
    async fn reveal_editor_source(&mut self, payload: &str) -> bool {
        let request = (payload.len() <= 8192)
            .then(|| serde_json::from_str::<FocusRequest>(payload).ok())
            .flatten()
            .filter(|r| r.is_valid() && r.selection.is_none());
        let view = self
            .focus
            .as_ref()
            .and_then(|(_, view)| view.read().clone());
        let revision = request.as_ref().and_then(|r| r.revision.clone());
        let mut response = match (view, request) {
            (Some(view), Some(request)) if request.revision.as_ref() == Some(&view.revision()) => {
                let result = tokio::task::spawn_blocking(move || {
                    let (start, end) = view.resolve_frame_loc(&request.position)?;
                    resolve_span_range(view.as_ref(), start..end)
                })
                .await;
                match result {
                    Ok(Some(jump)) => {
                        serde_json::to_value(ControlPlaneResponse::EditorScrollTo(jump))
                            .unwrap_or_else(|_| serde_json::json!({"status": "error"}))
                    }
                    Ok(None) => serde_json::json!({"status": "unmapped"}),
                    Err(error) => {
                        log::warn!("could not resolve desktop preview source: {error}");
                        serde_json::json!({"status": "error"})
                    }
                }
            }
            (Some(_), Some(_)) => serde_json::json!({"status": "stale"}),
            _ => serde_json::json!({"status": "invalid"}),
        };
        if response.get("event").is_some()
            && !self.focus.as_ref().is_some_and(|(_, view)| {
                view.read()
                    .as_ref()
                    .is_some_and(|view| Some(view.revision()) == revision)
            })
        {
            response = serde_json::json!({"status": "stale"});
        }
        response["revision"] = serde_json::json!(revision);
        self.send_message(
            WsMessage::Binary(format!("editor,{response}").into()),
            "SendEditorSource",
        )
        .await
    }

    /// Adapt only Tinymist's read-only panelScrollTo event to this viewer socket.
    async fn scroll_to_editor_source(&mut self, payload: &str) -> bool {
        #[derive(serde::Deserialize)]
        struct Request {
            revision: String,
            #[serde(flatten)]
            message: ControlPlaneMessage,
        }
        let request = (payload.len() <= 8192)
            .then(|| serde_json::from_str::<Request>(payload).ok())
            .flatten();
        let view = self
            .focus
            .as_ref()
            .and_then(|(_, view)| view.read().clone());
        let (Some(view), Some(request)) = (view, request) else {
            return true;
        };
        if request.revision != view.revision() {
            return true;
        }
        let ControlPlaneMessage::ResolveSourceLoc(location) = request.message else {
            return true;
        };
        let positions = tokio::task::spawn_blocking(move || {
            source_to_document_positions(view.as_ref(), location)
        })
        .await;
        let Ok(positions) = positions else {
            log::warn!("could not resolve desktop source-to-preview location");
            return true;
        };
        if positions.is_empty()
            || !self.focus.as_ref().is_some_and(|(_, view)| {
                view.read()
                    .as_ref()
                    .is_some_and(|view| view.revision() == request.revision)
            })
        {
            return true;
        }
        self.send_message(
            WsMessage::Binary(positions_req("jump", positions).into()),
            "SendEditorPanelJump",
        )
        .await
    }

    async fn highlight_selection(&mut self, payload: &str) -> bool {
        let request = (payload.len() <= 48 * 1024)
            .then(|| serde_json::from_str::<FocusRequest>(payload).ok())
            .flatten()
            .filter(|request| request.is_valid() && request.selection.is_some());
        let response = match (self.focus.as_ref(), request) {
            (Some((_, view)), Some(request)) => {
                let view = view.read().clone();
                match view {
                    Some(view) if request.revision.as_ref() == Some(&view.revision()) => {
                        match tokio::task::spawn_blocking(move || {
                            view.highlight_preview_selection(
                                &request.position,
                                &request.selection.unwrap(),
                            )
                        })
                        .await
                        {
                            Ok(status) => serde_json::json!({"status": status}),
                            Err(error) => {
                                log::warn!("could not highlight preview selection: {error}");
                                serde_json::json!({"status": "error"})
                            }
                        }
                    }
                    _ => serde_json::json!({"status": "stale"}),
                }
            }
            (None, _) => serde_json::json!({"status": "unsupported"}),
            _ => serde_json::json!({"status": "invalid"}),
        };
        self.send_message(
            WsMessage::Binary(format!("highlight,{response}").into()),
            "SendPreviewHighlight",
        )
        .await
    }

    async fn send_compile_status(&mut self) -> bool {
        let status = *self.compile_status.borrow_and_update();
        let Some(status) = status else { return true };
        let status = match status {
            CompileStatus::Compiling => "compiling",
            CompileStatus::CompileSuccess => "success",
            CompileStatus::CompileError => "error",
        };
        self.send_message(
            WsMessage::Binary(format!("compile-status,{status}").into()),
            "SendPreviewCompileStatus",
        )
        .await
    }

    pub async fn run(mut self) {
        if !self.send_compile_status().await {
            return;
        }
        loop {
            tokio::select! {
                Ok(()) = self.compile_status.changed() => {
                    if !self.send_compile_status().await {
                        break;
                    }
                }
                Ok(msg) = self.mailbox.recv() => {
                    log::trace!("WebviewActor: received message from mailbox: {msg:?}");
                    match msg {
                        WebviewActorRequest::SrcToDocJump(jump_info) => {
                            let msg = positions_req("jump", jump_info);
                            if !self.send_message(WsMessage::Binary(msg.into()), "WebViewActor").await {
                                break;
                            }
                        }
                        WebviewActorRequest::ViewportPosition(jump_info) => {
                            let msg = position_req("viewport", jump_info);
                            if !self.send_message(WsMessage::Binary(msg.into()), "WebViewActor").await {
                                break;
                            }
                        }
                    }
                }
                Some(svg) = self.svg_receiver.recv() => {
                    log::trace!("WebviewActor: received svg from renderer");
                    let _scope = typst_timing::TimingScope::new("webview_actor_send_svg");
                    if !self.send_message(WsMessage::Binary(svg.into()), "WebViewActor").await {
                        break;
                    }
                }
                msg = self.webview_websocket_conn.next() => {
                    let Some(msg) = msg else {
                        break;
                    };
                    log::trace!("WebviewActor: received message from websocket: {msg:?}");
                    let Ok(msg) = msg else {
                        log::info!("WebviewActor: no more messages from websocket: {}", msg.unwrap_err());
                      break;
                    };
                    let msg = match msg {
                        WsMessage::Text(msg) => msg,
                        WsMessage::Ping(msg) => {
                            if !self.send_message(WsMessage::Pong(msg), "WebViewActor").await {
                                break;
                            }
                            continue;
                        },
                        WsMessage::Pong(..) => {
                            continue;
                        },
                        _ =>  {
                            log::info!("WebviewActor: received non-text message from websocket: {msg:?}");
                            let _ = self.webview_websocket_conn.send(WsMessage::Text(format!("Webview Actor: error, received non-text message: {msg:?}")))
                            .await;
                            break;
                        }
                    };
                    if matches!(msg.as_str(), "current" | "current paged-flow-v1") {
                        if let Some((frames, _)) = &self.flow_frames {
                            frames.enabled.store(msg != "current", Ordering::Relaxed);
                        }
                        if !self.send_message(WsMessage::Binary("keepalive,true".into()), "WebViewActor").await {
                            break;
                        }
                        if msg == "current" && self.flow_frames.is_some()
                            && !self.send_message(WsMessage::Binary("paged-flow-capability,v1".into()), "WebViewActor").await
                        {
                            break;
                        }
                        self.render_sender.send(RenderActorRequest::RenderFullLatest).log_error("WebViewActor");
                    } else if msg == "ping" {
                        if !self.send_message(WsMessage::Binary("pong,".into()), "WebViewActor").await {
                            break;
                        }
                    } else if let Some(request) = msg.strip_prefix("paged-flow ") {
                        if !self.resolve_flow(request).await {
                            break;
                        }
                    } else if msg.starts_with("srclocation") {
                        let location = msg.split(' ').nth(1).unwrap();
                        self.editor_sender.send(EditorActorRequest::DocToSrcJumpResolve(
                            DocToSrcJumpResolveRequest {
                                span: location.trim().to_owned(),
                            },
                        )).log_error("WebViewActor");
                    } else if msg.starts_with("outline-sync") {
                        let location = msg.split(',').nth(1).unwrap();
                        let location = location.split(' ').collect::<Vec::<&str>>();
                        let page_no = location[0].parse().unwrap();
                        let x = location.get(1).map(|s| s.parse().unwrap()).unwrap_or(0.);
                        let y = location.get(2).map(|s| s.parse().unwrap()).unwrap_or(0.);
                        let pos = DocumentPosition { page_no, x, y };

                        self.broadcast_sender.send(WebviewActorRequest::ViewportPosition(pos)).log_error("WebViewActor");
                    } else if let Some(path) = msg.strip_prefix("src-editor ") {
                        if !self.reveal_editor_source(path).await {
                            break;
                        }
                    } else if let Some(request) = msg.strip_prefix("editor ") {
                        if !self.scroll_to_editor_source(request).await {
                            break;
                        }
                    } else if let Some(path) = msg.strip_prefix("src-point ") {
                        if self.focus.is_some() {
                            if !self.record_focus(path).await {
                                break;
                            }
                        } else if let Ok(path) = serde_json::from_str(path) {
                            self.render_sender.send(RenderActorRequest::WebviewResolveFrameLoc(path)).log_error("WebViewActor");
                        }
                    } else if let Some(selection) = msg.strip_prefix("src-highlight ") {
                        if !self.highlight_selection(selection).await {
                            break;
                        }
                    } else if let Some(state) = msg.strip_prefix("viewer-window-state ") {
                        if let Ok(state) = serde_json::from_str::<ViewerWindowStateMessage>(state) {
                            self.editor_sender.send(EditorActorRequest::ViewerWindowState(state)).log_error("WebViewActor");
                        };
                    } else {
                        let err = self.webview_websocket_conn.send(WsMessage::Text(format!("error, received unknown message: {msg}"))).await;
                        log::info!("WebviewActor: received unknown message from websocket: {msg} {err:?}");
                        break;
                    }
                }
                else => {
                    break;
                }
            }
        }
        log::info!("WebviewActor: exiting");
    }
}
