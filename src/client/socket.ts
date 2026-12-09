// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

import type { ClientMessage, ServerMessage } from "../shared/protocol";

const PING_MS = 25_000;
/**
 * How long a ping may go unanswered before the socket is taken as dead. iOS can leave one looking open after
 * the phone sleeps, with nothing arriving and nothing sent getting through; only a ping that is never
 * answered shows it.
 */
const PONG_WAIT_MS = 10_000;
/** Back in front, an open socket is asked at once and given this long to answer. */
const WAKE_WAIT_MS = 4_000;
const encoder = new TextEncoder();

export function parseServerMessage(text: string): ServerMessage | null {
  try {
    const m = JSON.parse(text);
    return m && typeof m.t === "string" ? (m as ServerMessage) : null;
  } catch {
    return null;
  }
}

/** Exponential backoff starting at 250 ms, capped at 5 s. */
export function backoffDelay(attempt: number): number {
  return Math.min(5000, 250 * 2 ** attempt);
}

export interface ConnectionHandlers {
  onOpen(): void;
  /** nextDelayMs: how long until the automatic retry. */
  onClose(nextDelayMs: number): void;
  onMessage(m: ServerMessage): void;
  onOutput(bytes: Uint8Array): void;
}

export class Connection {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private closed = false;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private deadTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the server was last heard from, by anything it sent. */
  private heard = 0;
  /** This socket's server answers pings: an older one never does, and its quiet socket is not taken as dead. */
  private answers = false;

  constructor(
    private readonly url: string,
    private readonly h: ConnectionHandlers,
    private readonly options?: { headers?: Record<string, string>; pingMs?: number; pongWaitMs?: number },
  ) {}

  connect(): void {
    if (this.closed) return;
    if (this.ws) return;
    const ws = new WebSocket(this.url, this.options as any);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onopen = () => {
      this.attempt = 0;
      this.heard = Date.now();
      this.answers = false;
      // Asked at once, to learn whether this server answers.
      this.send({ t: "ping" });
      this.pingTimer = setInterval(() => this.probe(this.options?.pongWaitMs ?? PONG_WAIT_MS), this.options?.pingMs ?? PING_MS);
      this.h.onOpen();
    };
    ws.onmessage = (e) => {
      this.heard = Date.now();
      if (typeof e.data === "string") {
        const m = parseServerMessage(e.data);
        if (m?.t === "pong") this.answers = true;
        else if (m) this.h.onMessage(m);
      } else {
        this.h.onOutput(new Uint8Array(e.data as ArrayBuffer));
      }
    };
    ws.onclose = () => this.lost(ws);
    ws.onerror = () => ws.close();
  }

  /** The socket is gone, closed or found dead: say so and come back after the backoff. */
  private lost(ws: WebSocket): void {
    if (this.ws !== ws) return;
    clearInterval(this.pingTimer);
    clearTimeout(this.deadTimer);
    this.deadTimer = undefined;
    this.ws = null;
    const delay = backoffDelay(this.attempt++);
    this.h.onClose(delay);
    if (!this.closed) {
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    }
  }

  /** Ping, and drop the socket if nothing at all comes back within `waitMs`. */
  private probe(waitMs: number): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.deadTimer !== undefined) return;
    const asked = Date.now();
    this.send({ t: "ping" });
    if (!this.answers) return;
    this.deadTimer = setTimeout(() => {
      this.deadTimer = undefined;
      if (this.ws !== ws || this.heard >= asked) return;
      // Not waited on to close: a dead socket's close can take minutes to come.
      ws.onclose = ws.onmessage = ws.onerror = null;
      try { ws.close(); } catch {}
      this.lost(ws);
    }, waitMs);
  }

  /** Whether it went: a note's unsaved edit stays unsaved until one does. */
  send(m: ClientMessage): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(m));
    return true;
  }

  sendInput(data: string): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(encoder.encode(data));
  }

  /**
   * Reconnect now instead of waiting out the backoff. A socket that still looks open is asked first, and
   * replaced within a few seconds if it does not answer.
   */
  retryNow(): void {
    clearTimeout(this.reconnectTimer);
    if (this.ws?.readyState === WebSocket.OPEN) return this.probe(WAKE_WAIT_MS);
    this.connect();
  }

  /** Permanently close; no reconnect. */
  close(): void {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.deadTimer);
    this.deadTimer = undefined;
    clearInterval(this.pingTimer);
    this.ws?.close();
    this.ws = null;
  }

  /** Simulate a dropped connection (tests only). Reconnect logic still runs. */
  dropForTest(): void {
    this.ws?.close();
  }
}
