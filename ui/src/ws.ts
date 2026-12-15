// SPDX-License-Identifier: MIT
// Progressive WebSocket push transport feeding sure-state entity stores.
// Uses the browser's native WebSocket (cookie-authenticated, same-origin) and
// sends a hello envelope with the active company/book scope.

export interface PushEventMessage {
  entityType: string;
  type: string;
  entity?: Record<string, unknown>;
}

type Handler = (event: PushEventMessage) => void;
type StatusListener = (status: "connecting" | "connected" | "disconnected") => void;

export class PushBus {
  private ws: WebSocket | null = null;
  private handlers = new Map<string, Set<Handler>>();
  private statusListeners = new Set<StatusListener>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private scope: { companyId: string; bookId: string } = { companyId: "", bookId: "" };
  status: "connecting" | "connected" | "disconnected" = "disconnected";

  connect(scope: { companyId: string; bookId: string }): void {
    this.scope = scope;
    this.destroyed = false;
    this.open();
  }

  clearHandlers(): void {
    this.handlers.clear();
  }

  setScope(scope: { companyId: string; bookId: string }): void {
    this.scope = scope;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "hello", ...scope }));
    }
  }

  private setStatus(status: "connecting" | "connected" | "disconnected"): void {
    this.status = status;
    for (const listener of this.statusListeners) {
      try {
        listener(status);
      } catch {
        // ignore listener failures
      }
    }
  }

  private open(): void {
    if (this.destroyed) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    this.setStatus("connecting");
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    let socket: WebSocket;
    try {
      socket = new WebSocket(`${proto}//${location.host}/ws`);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;
    socket.addEventListener("open", () => {
      if (this.ws !== socket) return;
      this.setStatus("connected");
      socket.send(JSON.stringify({ type: "hello", ...this.scope }));
    });
    socket.addEventListener("message", (event) => {
      if (this.ws !== socket) return;
      let data: unknown;
      try {
        data = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!data || typeof data !== "object") return;
      const record = data as Record<string, unknown>;
      if (typeof record.entityType !== "string") return;
      const message: PushEventMessage = {
        entityType: record.entityType,
        type: typeof record.type === "string" ? record.type : "updated",
        ...(record.entity && typeof record.entity === "object"
          ? { entity: record.entity as Record<string, unknown> }
          : {}),
      };
      const set = this.handlers.get(message.entityType);
      if (!set) return;
      for (const handler of [...set]) {
        try {
          handler(message);
        } catch {
          // ignore listener failures
        }
      }
    });
    socket.addEventListener("close", () => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.setStatus("disconnected");
      if (!this.destroyed) this.scheduleReconnect();
    });
    socket.addEventListener("error", () => {
      // close event follows and handles reconnect
    });
  }

  private scheduleReconnect(): void {
    if (this.destroyed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, 1200);
  }

  subscribe(entityType: string, handler: Handler): () => void {
    let set = this.handlers.get(entityType);
    if (!set) {
      set = new Set();
      this.handlers.set(entityType, set);
    }
    set.add(handler);
    return () => {
      this.handlers.get(entityType)?.delete(handler);
    };
  }

  onStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  close(): void {
    this.destroyed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.ws;
    this.ws = null;
    if (socket) {
      try {
        socket.close();
      } catch {
        // ignore
      }
    }
    this.setStatus("disconnected");
  }
}
