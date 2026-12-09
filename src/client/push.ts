// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

/**
 * Notifications on this device: the service worker that shows them, and the subscription the server pushes to. A
 * browser offers them only on the https address; an iPhone or iPad only to the page added to its Home Screen.
 */

export function pushSupported(): boolean {
  return window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

/** Why this device can't have them, in words, or null when it can. */
export function pushBlocked(): string | null {
  if (!window.isSecureContext) return "Notifications need the https address of this server";
  if (pushSupported()) return Notification.permission === "denied" ? "Notifications are blocked for this site in the browser's settings" : null;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  return ios ? "On an iPhone or iPad: Share › Add to Home Screen, then open muxnexus from there to turn notifications on" : "This browser can't show notifications";
}

let registering: Promise<ServiceWorkerRegistration> | null = null;
function registration(): Promise<ServiceWorkerRegistration> {
  registering ??= navigator.serviceWorker.register("/sw.js", { scope: "/" });
  return registering;
}

/** This device's subscription, if it has one. */
export async function currentEndpoint(): Promise<string | null> {
  if (!pushSupported()) return null;
  const reg = await registration();
  return (await reg.pushManager.getSubscription())?.endpoint ?? null;
}

/** The subscription again, as JSON, for a server that lost it; null with none. */
export async function currentSubscription(): Promise<{ endpoint: string; keys: { p256dh: string; auth: string } } | null> {
  if (!pushSupported()) return null;
  const sub = await (await registration()).pushManager.getSubscription();
  return sub ? (sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } }) : null;
}

const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

/**
 * Asks for permission and subscribes with the server's `key`. Called straight from a tap: Safari asks only then.
 * Throws with the reason when it can't.
 */
export async function turnOn(key: string): Promise<{ endpoint: string; keys: { p256dh: string; auth: string } }> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") throw new Error("Notifications weren't allowed");
  const reg = await registration();
  await navigator.serviceWorker.ready;
  const had = await reg.pushManager.getSubscription();
  // Made with another server key (the server's key file was replaced): pushes signed with this one would be refused.
  if (had && had.options.applicationServerKey && btoa(String.fromCharCode(...new Uint8Array(had.options.applicationServerKey))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") !== key) {
    await had.unsubscribe();
  }
  const sub = (await reg.pushManager.getSubscription()) ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromB64url(key) });
  return sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
}

/** Unsubscribes this device; its endpoint, for the server to forget, or null if it had none. */
export async function turnOff(): Promise<string | null> {
  const sub = await (await registration()).pushManager.getSubscription();
  if (!sub) return null;
  await sub.unsubscribe();
  return sub.endpoint;
}
