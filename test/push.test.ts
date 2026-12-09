import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { b64url, createPusher, ecdhKeys, encrypt, fromB64url, isSubscription } from "../src/server/push";

const root = mkdtempSync(join(tmpdir(), "mxn-push-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("encrypts as RFC 8291's own example does, byte for byte", async () => {
  const as = await ecdhKeys(fromB64url("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"), fromB64url("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8"));
  const body = await encrypt(new TextEncoder().encode("When I grow up, I want to be a watermelon"), {
    p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    auth: "BTBZMqHH6r4Tts7J_aSIgg",
  }, { as, salt: fromB64url("DGv6ra1nlYgDCS1FRnbzlw") });
  expect(b64url(body)).toBe("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
});

test("signs for the push service's origin, keeps its key and devices private, and forgets a device that is gone", async () => {
  const posted: { url: string; init: RequestInit }[] = [];
  let status = 201;
  const dir = join(root, "state");
  const pusher = await createPusher({ dir, post: async (url, init) => { posted.push({ url, init }); return { status }; } });
  const ua = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const sub = { endpoint: "https://web.push.apple.com/QGx-abc", keys: { p256dh: b64url(new Uint8Array(await crypto.subtle.exportKey("raw", ua.publicKey))), auth: b64url(crypto.getRandomValues(new Uint8Array(16))) } };
  expect(isSubscription(sub)).toBe(true);
  expect(isSubscription({ ...sub, endpoint: "http://insecure.example/x" })).toBe(false);
  expect(isSubscription({ ...sub, keys: { p256dh: "short", auth: sub.keys.auth } })).toBe(false);
  pusher.add(sub);
  await pusher.send({ title: "muxnexus needs you", body: "Allow Bash?", tag: "@33", url: "/?tab=@33" });
  expect(posted).toHaveLength(1);
  const h = posted[0]!.init.headers as Record<string, string>;
  expect(h["Content-Encoding"]).toBe("aes128gcm");
  expect(h.Topic).toBe("33");
  const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(h.Authorization!)!;
  expect(k).toBe(pusher.publicKey);
  const [head, claims, sig] = jwt!.split(".");
  expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toMatchObject({ aud: "https://web.push.apple.com", sub: "mailto:muxnexus@example.com" });
  const pub = await crypto.subtle.importKey("raw", fromB64url(k!), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, fromB64url(sig!), new TextEncoder().encode(`${head}.${claims}`))).toBe(true);
  expect(statSync(join(dir, "push-key.json")).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, "push-subscriptions.json")).mode & 0o777).toBe(0o600);
  // The same key and devices after a restart.
  const again = await createPusher({ dir, post: async () => ({ status: 201 }) });
  expect([again.publicKey, again.count()]).toEqual([pusher.publicKey, 1]);
  status = 410;
  await pusher.send({ title: "t", body: "b", tag: "@33", url: "/" });
  expect(pusher.count()).toBe(0);
});

test("a subscription is taken only for a browser's push service, never any https address", () => {
  const keys = { p256dh: b64url(new Uint8Array(65).fill(4)), auth: b64url(new Uint8Array(16)) };
  for (const endpoint of ["https://fcm.googleapis.com/fcm/send/x", "https://web.push.apple.com/QG", "https://updates.push.services.mozilla.com/wpush/v2/x", "https://wns2-par02p.notify.windows.com/w/?token=x"]) {
    expect(isSubscription({ endpoint, keys })).toBe(true);
  }
  for (const endpoint of ["https://10.0.0.5:8443/admin", "https://localhost/x", "https://fcm.googleapis.com.evil.example/x", "https://evilpush.apple.com.example/x", "https://fcm.googleapis.com:8443/x"]) {
    expect(isSubscription({ endpoint, keys })).toBe(false);
  }
});
