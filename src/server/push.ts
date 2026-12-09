// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Web Push, as browsers take it: a phone that turned notifications on gets one when an agent waits on the user or
 * ends a long turn, with the page closed. The message is encrypted for that device (RFC 8291, aes128gcm) and the
 * request signed with this server's own key (VAPID, RFC 8292): the push service that carries it reads neither.
 * WebCrypto only; nothing to install.
 */

export const PUSH_DIR = join(homedir(), ".local", "state", "muxnexus");

export interface PushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface PushMessage {
  title: string;
  body: string;
  /** One notification per tab: a newer one replaces the last, on the phone and in the push service's queue. */
  tag: string;
  /** Opened when the notification is tapped. */
  url: string;
}

const enc = new TextEncoder();
/** Bytes WebCrypto takes: backed by a plain ArrayBuffer. */
type Bytes = Uint8Array<ArrayBuffer>;

export function b64url(bytes: Bytes): string {
  return Buffer.from(bytes).toString("base64url");
}
export function fromB64url(s: string): Bytes {
  return new Uint8Array(Buffer.from(s, "base64url"));
}

function concat(...parts: Bytes[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function hmac(key: Bytes, data: Bytes): Promise<Bytes> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}

/** A P-256 private key from its raw scalar and public point, as WebCrypto takes one. */
function privateJwk(d: Bytes, pub: Bytes): JsonWebKey {
  return { kty: "EC", crv: "P-256", d: b64url(d), x: b64url(pub.subarray(1, 33)), y: b64url(pub.subarray(33, 65)), ext: true };
}

export interface EcKeys { privateKey: CryptoKey; publicRaw: Bytes }

async function newEcdh(): Promise<EcKeys> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  return { privateKey: pair.privateKey, publicRaw: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)) };
}

/** An ECDH key from a raw private scalar and its public point (tests: RFC 8291's example keys). */
export async function ecdhKeys(d: Bytes, pub: Bytes): Promise<EcKeys> {
  return { privateKey: await crypto.subtle.importKey("jwk", privateJwk(d, pub), { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]), publicRaw: pub };
}

/**
 * `plaintext` encrypted for one subscription, as the body of a push (RFC 8291 §3-4, one record). `as` and `salt` are
 * fresh for every message; given, they are the test's.
 */
export async function encrypt(plaintext: Bytes, sub: PushSubscription["keys"], given?: { as: EcKeys; salt: Bytes }): Promise<Bytes> {
  const uaPublic = fromB64url(sub.p256dh);
  const auth = fromB64url(sub.auth);
  const as = given?.as ?? await newEcdh();
  const salt = given?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const ua = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: ua }, as.privateKey, 256));
  // HKDF by hand: each expansion here is one block.
  const prkKey = await hmac(auth, shared);
  const ikm = await hmac(prkKey, concat(enc.encode("WebPush: info\0"), uaPublic, as.publicRaw, new Uint8Array([1])));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, enc.encode("Content-Encoding: aes128gcm\0\x01"))).subarray(0, 16);
  const nonce = (await hmac(prk, enc.encode("Content-Encoding: nonce\0\x01"))).subarray(0, 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  // The last (only) record ends with 0x02, no padding after it.
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(plaintext, new Uint8Array([2]))));
  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096);
  return concat(salt, rs, new Uint8Array([as.publicRaw.length]), as.publicRaw, sealed);
}

/** The signing key, kept so the subscriptions made with its public half stay good across restarts. */
interface Vapid { privateKey: CryptoKey; publicKey: string }

async function loadVapid(file: string): Promise<Vapid> {
  let saved: { d: string; pub: string } | null = null;
  try { saved = JSON.parse(readFileSync(file, "utf8")); } catch { /* none yet */ }
  if (!saved?.d || !saved.pub) {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    saved = { d: jwk.d!, pub: b64url(pub) };
    writePrivate(file, JSON.stringify(saved));
  }
  const pub = fromB64url(saved.pub);
  const privateKey = await crypto.subtle.importKey("jwk", privateJwk(fromB64url(saved.d), pub), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  return { privateKey, publicKey: saved.pub };
}

function writePrivate(file: string, text: string) {
  mkdirSync(join(file, ".."), { recursive: true });
  const aside = `${file}.${process.pid}`;
  writeFileSync(aside, text, { mode: 0o600 });
  chmodSync(aside, 0o600);
  renameSync(aside, file);
}

/** The `Authorization` header for a push to `endpoint`: a JWT for its origin, good for 12 hours (RFC 8292). */
export async function vapidHeader(endpoint: string, vapid: Vapid, contact: string, now = Date.now()): Promise<string> {
  const head = b64url(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64url(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: contact })));
  // WebCrypto's ECDSA signature is r‖s, as JWS wants it.
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, vapid.privateKey, enc.encode(`${head}.${claims}`)));
  return `vapid t=${head}.${claims}.${b64url(sig)}, k=${vapid.publicKey}`;
}

/**
 * The push services browsers subscribe with: Chrome's, Apple's, Firefox's and Edge's. A subscription for any other
 * host is refused, or anyone who can open a socket here could make this server POST wherever they like.
 */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^(?:[a-z0-9-]+\.)*push\.apple\.com$/, /^(?:[a-z0-9-]+\.)*push\.services\.mozilla\.com$/, /^(?:[a-z0-9-]+\.)*notify\.windows\.com$/];

/** Whether `s` is a subscription as a browser's PushManager hands one out, for a known push service. */
export function isSubscription(s: unknown): s is PushSubscription {
  const x = s as PushSubscription;
  try {
    const url = typeof x?.endpoint === "string" ? new URL(x.endpoint) : null;
    return !!url && url.protocol === "https:" && url.port === "" && PUSH_HOSTS.some((h) => h.test(url.hostname)) && typeof x.keys?.p256dh === "string" && typeof x.keys.auth === "string"
      && fromB64url(x.keys.p256dh).length === 65 && fromB64url(x.keys.auth).length >= 16;
  } catch {
    return false;
  }
}

export type Pusher = Awaited<ReturnType<typeof createPusher>>;

/**
 * The devices that asked for notifications, kept in `dir/push-subscriptions.json`, and the key that signs for them in
 * `dir/push-key.json`, both readable by this user alone. `post` is the network (tests stand in for it).
 */
export async function createPusher(opts: {
  dir?: string;
  /** Who runs this server, for a push service that needs to reach them (RFC 8292 `sub`). Nothing personal by default. */
  contact?: string;
  post?: (url: string, init: RequestInit) => Promise<{ status: number }>;
} = {}) {
  const dir = opts.dir ?? PUSH_DIR;
  const subsFile = join(dir, "push-subscriptions.json");
  const vapid = await loadVapid(join(dir, "push-key.json"));
  const contact = opts.contact ?? process.env.MUXNEXUS_PUSH_CONTACT ?? "mailto:muxnexus@example.com";
  const post = opts.post ?? ((url, init) => fetch(url, init));
  let subs: PushSubscription[] = [];
  try {
    const saved = JSON.parse(readFileSync(subsFile, "utf8"));
    if (Array.isArray(saved)) subs = saved.filter(isSubscription);
  } catch { /* none yet */ }
  const save = () => writePrivate(subsFile, JSON.stringify(subs, null, 2));

  return {
    publicKey: vapid.publicKey,
    count: () => subs.length,
    has: (endpoint: string) => subs.some((s) => s.endpoint === endpoint),
    add(sub: PushSubscription) {
      subs = [...subs.filter((s) => s.endpoint !== sub.endpoint), { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }];
      save();
    },
    remove(endpoint: string) {
      const before = subs.length;
      subs = subs.filter((s) => s.endpoint !== endpoint);
      if (subs.length !== before) save();
    },
    /** To every device; one the push service says is gone (404, 410) is forgotten. */
    async send(m: PushMessage): Promise<void> {
      const body = enc.encode(JSON.stringify(m));
      await Promise.all(subs.map(async (s) => {
        try {
          const res = await post(s.endpoint, {
            method: "POST",
            headers: {
              Authorization: await vapidHeader(s.endpoint, vapid, contact),
              "Content-Encoding": "aes128gcm",
              "Content-Type": "application/octet-stream",
              // Unread after an hour, a note that something waited is stale: the sidebar says what waits now.
              TTL: "3600",
              Urgency: "high",
              // A newer note for the same tab takes the queued one's place.
              Topic: m.tag.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || "muxnexus",
            },
            body: await encrypt(body, s.keys),
          });
          if (res.status === 404 || res.status === 410) this.remove(s.endpoint);
          else if (res.status >= 400) console.warn(`push: ${new URL(s.endpoint).host} answered ${res.status}`);
        } catch (e) {
          console.warn(`push: ${e instanceof Error ? e.message : String(e)}`);
        }
      }));
    },
  };
}

export const pushStateExists = (dir = PUSH_DIR) => existsSync(join(dir, "push-subscriptions.json"));
