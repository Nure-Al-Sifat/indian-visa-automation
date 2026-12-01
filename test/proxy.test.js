import test from "node:test";
import assert from "node:assert/strict";
import { parseProxy, maskProxy, describeProxy, resolveProxy, toPlaywrightProxy, checkRoute } from "../src/proxy.js";
import { parseAccounts } from "../src/accounts.js";

test("parseProxy reads the URL form with a login", () => {
  assert.deepEqual(parseProxy("http://myuser:my%40pass@BD.Proxy-Provider.com:8080"), {
    protocol: "http",
    host: "bd.proxy-provider.com",
    port: 8080,
    server: "http://bd.proxy-provider.com:8080",
    username: "myuser",
    password: "my@pass",
  });
});

test("parseProxy reads the provider form, with and without a login", () => {
  assert.deepEqual(parseProxy("103.45.67.89:3128:u1:p:a:ss"), {
    protocol: "http", host: "103.45.67.89", port: 3128, server: "http://103.45.67.89:3128", username: "u1", password: "p:a:ss",
  });
  assert.deepEqual(parseProxy(" 103.45.67.89:3128 "), {
    protocol: "http", host: "103.45.67.89", port: 3128, server: "http://103.45.67.89:3128",
  });
  assert.equal(parseProxy("socks5://10.0.0.2:1080").server, "socks5://10.0.0.2:1080");
});

test("parseProxy treats empty as direct and rejects bad values without leaking the password", () => {
  assert.equal(parseProxy(""), null);
  assert.equal(parseProxy(undefined), null);
  for (const bad of ["ftp://h:21", "http://u:secret@host", "host", "host:99999", "host:80:user", "http://u:secret@ho st:80", "socks5://u:secret@h:1080"]) {
    assert.throws(() => parseProxy(bad), (error) => !error.message.includes("secret"), bad);
  }
});

test("maskProxy and describeProxy hide the password", () => {
  assert.equal(maskProxy("http://myuser:mypass@host:8080"), "http://myuser:***@host:8080");
  assert.equal(maskProxy("host:8080:myuser:mypass"), "host:8080:myuser:***");
  assert.equal(maskProxy("host:8080"), "host:8080");
  assert.equal(describeProxy(parseProxy("host:8080:myuser:mypass")), "http://myuser:***@host:8080");
  assert.equal(describeProxy(null), "Direct (no proxy)");
});

test("resolveProxy prefers the account, then the default, then direct", () => {
  assert.equal(resolveProxy({ accountProxy: "a.com:1", defaultProxy: "b.com:2" }).proxy.host, "a.com");
  assert.equal(resolveProxy({ accountProxy: "", defaultProxy: "b.com:2" }).source, "default");
  assert.deepEqual(resolveProxy({}), { source: "direct", proxy: null });
  const broken = resolveProxy({ accountProxy: "nonsense", defaultProxy: "b.com:2" });
  assert.equal(broken.source, "account");
  assert.equal(broken.proxy, null);
  assert.match(broken.error, /could not be read/);
});

test("toPlaywrightProxy builds the browser option", () => {
  assert.equal(toPlaywrightProxy(null), undefined);
  assert.deepEqual(toPlaywrightProxy(parseProxy("http://u:p@h:1")), { server: "http://h:1", username: "u", password: "p" });
});

test("checkRoute reports a proxy login refusal and a working route", async () => {
  const fake = (status, fail) => ({
    request: {
      get: async () => {
        if (fail) throw new Error(`net::ERR_PROXY_CONNECTION_FAILED at http://u:secret@h:1/\nmore`);
        return { status: () => status, dispose: async () => {} };
      },
    },
  });
  assert.equal((await checkRoute(fake(200), "https://x/")).ok, true);
  assert.equal((await checkRoute(fake(403), "https://x/")).ok, true);
  const refused = await checkRoute(fake(407), "https://x/");
  assert.equal(refused.ok, false);
  assert.match(refused.error, /407/);
  const dead = await checkRoute(fake(0, true), "https://x/");
  assert.equal(dead.ok, false);
  assert.ok(!dead.error.includes("secret"));
});

test("accounts keep their optional proxy", () => {
  const parsed = parseAccounts({
    user1: { contactNumber: "01700000001", password: "x", proxy: " http://u:p@h:8080 " },
    user2: { contactNumber: "01700000002", password: "y" },
  });
  assert.equal(parsed.accounts[0].proxy, "http://u:p@h:8080");
  assert.equal(parsed.accounts[1].proxy, "");
});
