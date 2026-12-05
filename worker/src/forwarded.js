// Requests relayed by the forwarder (forward/), which serves the public hostnames while their zone sits in a
// different Cloudflare account from these Workers. A relayed request arrives on the workers.dev hostname with
// a Cloudflare address as cf-connecting-ip, so the forwarder adds the public URL and the visitor's IP.
// unforward() rebuilds the request as the visitor sent it, but only when FORWARD_HEADER matches the
// FORWARD_SECRET both Workers share; otherwise it removes those headers and leaves the request as it came.
// With FORWARD_SECRET unset it changes nothing.
export const FORWARD_HEADER = "x-rssd-forward";
export const URL_HEADER = "x-rssd-url";
export const IP_HEADER = "x-rssd-ip";

async function same(given, secret) {
  const d = async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([d(given), d(secret)]);
  let x = 0; for (let i = 0; i < a.length; i++) x |= a[i] ^ b[i];
  return x === 0;
}

export async function unforward(req, env) {
  const given = req.headers.get(FORWARD_HEADER);
  if (given === null) return req;
  const h = new Headers(req.headers);
  h.delete(FORWARD_HEADER); h.delete(URL_HEADER); h.delete(IP_HEADER);
  let url = req.url;
  if (env.FORWARD_SECRET && given && await same(given, env.FORWARD_SECRET)) {
    try { url = new URL(req.headers.get(URL_HEADER)).href; } catch {}
    const ip = req.headers.get(IP_HEADER);
    if (ip) h.set("cf-connecting-ip", ip); else h.delete("cf-connecting-ip");
  }
  return new Request(url, { method: req.method, headers: h, body: req.body, redirect: "manual", cf: req.cf });
}
