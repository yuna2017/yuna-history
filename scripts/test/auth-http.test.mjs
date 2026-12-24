// 鉴权与写接口防护回归：会话撤销、角色以当前配置为准、限流、CSRF、请求体限制、媒体路径。
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { ADMIN_CODE, CONTRIB_CODE, CONTRIB_CODE_ID, call, fakeWebpDataUrl, getFunctions, login, setupRepo } from "./helpers.mjs";

beforeEach(async () => {
  const auth = await (await getFunctions()).importShared("auth");
  auth.resetMemoryLoginThrottle();
});

describe("会话", () => {
  it("登录返回的用户信息不含安全码指纹", async () => {
    const { env } = setupRepo();
    const res = await login(env, ADMIN_CODE);
    assert.equal(res.status, 200);
    assert.equal(res.data.user.role, "admin");
    assert.equal("kid" in res.data.user, false);
    const me = await call(env, "GET", "/api/auth/me", { cookie: res.cookie });
    assert.equal(me.data.authenticated, true);
    assert.equal("kid" in me.data.user, false);
  });

  it("更换 ACCESS_CODES 后用旧码登录的会话立即失效", async () => {
    const { env } = setupRepo();
    const { cookie } = await login(env, ADMIN_CODE);
    env.ACCESS_CODES = "another-admin-code-0001";
    const me = await call(env, "GET", "/api/auth/me", { cookie });
    assert.equal(me.data.authenticated, false);
  });

  it("ACCESS_CODES 是单独一个码：首尾空白与引号被忽略", async () => {
    const { env } = setupRepo();
    env.ACCESS_CODES = `  "${ADMIN_CODE}"\n`;
    const res = await login(env, ADMIN_CODE);
    assert.equal(res.status, 200);
    assert.equal(res.data.user.role, "admin");
  });

  it("ACCESS_CODES 写成 JSON 或过短时给出明确提示", async () => {
    const { env } = setupRepo();
    env.ACCESS_CODES = JSON.stringify([{ code: ADMIN_CODE }]);
    let res = await login(env, ADMIN_CODE);
    assert.equal(res.status, 500);
    assert.match(res.data.error, /不要用 JSON/);

    env.ACCESS_CODES = "short";
    res = await login(env, "short");
    assert.equal(res.status, 500);
    assert.match(res.data.error, /至少需要 12 位/);
  });

  it("篡改 Cookie 载荷会被拒绝", async () => {
    const { env } = setupRepo();
    const { cookie } = await login(env, CONTRIB_CODE);
    const [name, token] = cookie.split("=");
    const [payload, sig] = token.split(".");
    const user = JSON.parse(Buffer.from(payload, "base64url").toString());
    user.role = "admin";
    const forged = `${name}=${Buffer.from(JSON.stringify(user)).toString("base64url")}.${sig}`;
    const me = await call(env, "GET", "/api/auth/me", { cookie: forged });
    assert.equal(me.data.authenticated, false);
  });
});

describe("登录限流", () => {
  it("同一 IP 连续失败 8 次后返回 429，其他 IP 不受影响", async () => {
    const { env } = setupRepo();
    const ip = { "CF-Connecting-IP": "198.51.100.7" };
    for (let i = 0; i < 8; i++) {
      const r = await call(env, "POST", "/api/auth/login", { body: { code: `wrong-${i}` }, headers: ip });
      assert.equal(r.status, 401);
    }
    const blocked = await call(env, "POST", "/api/auth/login", { body: { code: ADMIN_CODE }, headers: ip });
    assert.equal(blocked.status, 429);
    const other = await call(env, "POST", "/api/auth/login", {
      body: { code: ADMIN_CODE },
      headers: { "CF-Connecting-IP": "198.51.100.8" },
    });
    assert.equal(other.status, 200);
  });

  it("绑定 KV 时计数写入 KV", async () => {
    const { env } = setupRepo();
    const store = new Map();
    env.AUTH_KV = {
      async get(k, type) {
        const v = store.get(k);
        return v === undefined ? null : type === "json" ? JSON.parse(v) : v;
      },
      async put(k, v) {
        store.set(k, v);
      },
      async delete(k) {
        store.delete(k);
      },
    };
    await call(env, "POST", "/api/auth/login", { body: { code: "wrong" } });
    assert.ok(store.has("login-fail:global"));
    assert.ok([...store.keys()].some((k) => k.startsWith("login-fail:ip:")));
  });

  it("不信任 X-Forwarded-For", async () => {
    const { env } = setupRepo();
    for (let i = 0; i < 8; i++) {
      await call(env, "POST", "/api/auth/login", {
        body: { code: "wrong" },
        headers: { "CF-Connecting-IP": "198.51.100.9", "X-Forwarded-For": `10.0.0.${i}` },
      });
    }
    const r = await call(env, "POST", "/api/auth/login", {
      body: { code: ADMIN_CODE },
      headers: { "CF-Connecting-IP": "198.51.100.9", "X-Forwarded-For": "10.0.0.99" },
    });
    assert.equal(r.status, 429);
  });
});

describe("写接口防护", () => {
  it("缺少 Origin 与 Referer 的写请求被拒绝", async () => {
    const { env } = setupRepo();
    const r = await call(env, "POST", "/api/auth/login", { body: { code: ADMIN_CODE }, origin: null });
    assert.equal(r.status, 403);
  });

  it("跨站 Origin 被拒绝", async () => {
    const { env } = setupRepo();
    const r = await call(env, "POST", "/api/auth/login", { body: { code: ADMIN_CODE }, origin: "https://evil.example" });
    assert.equal(r.status, 403);
  });

  it("非 JSON 请求体返回 415", async () => {
    const { env } = setupRepo();
    const r = await call(env, "POST", "/api/auth/login", {
      body: "code=x",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    assert.equal(r.status, 415);
  });

  it("6 张满额照片的请求体在上限内，超出上限返回 413", async () => {
    const { env } = setupRepo();
    const { cookie } = await login(env, ADMIN_CODE);
    const big = (seed) => ({ dataUrl: fakeWebpDataUrl(seed, 500 * 1024) });
    const event = { id: "2026-big-photos", date: "2026", title: "大图", branch: "main" };
    const ok = await call(env, "POST", "/api/events", {
      cookie,
      body: { event, pendingPhotos: [1, 2, 3, 4, 5, 6].map(big) },
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.data).slice(0, 200));

    const tooBig = await call(env, "POST", "/api/events", {
      cookie,
      body: { event: { ...event, id: "2026-too-big" }, pendingPhotos: [1, 2, 3, 4, 5, 6].map(big), pad: "x".repeat(800 * 1024) },
    });
    assert.equal(tooBig.status, 413);
  });

  it("文件头与声明格式不符的图片被拒绝", async () => {
    const { env } = setupRepo();
    const { cookie } = await login(env, ADMIN_CODE);
    const fake = `data:image/webp;base64,${Buffer.from("<svg onload=alert(1)>").toString("base64")}`;
    const r = await call(env, "POST", "/api/events", {
      cookie,
      body: { event: { id: "2026-bad-img", date: "2026", title: "坏图", branch: "main" }, pendingPhotos: [{ dataUrl: fake }] },
    });
    assert.equal(r.status, 400);
  });

  it("javascript: 链接、协议相对链接与 http 照片被过滤", async () => {
    const { gh, env } = setupRepo();
    const { cookie } = await login(env, ADMIN_CODE);
    const r = await call(env, "POST", "/api/events", {
      cookie,
      body: {
        event: {
          id: "2026-links",
          date: "2026",
          title: "链接",
          branch: "main",
          links: [
            { label: "a", href: "javascript:alert(1)" },
            { label: "b", href: "//evil.example/x" },
            { label: "c", href: "https://www.yuna.team/" },
          ],
          photos: [{ src: "http://tracker.example/p.png" }, { src: "https://img.example/ok.webp" }],
        },
      },
    });
    assert.equal(r.status, 201);
    const ev = JSON.parse(gh.readFile("draft", "data/events/2026-links.json").toString());
    assert.deepEqual(ev.links.map((l) => l.label), ["c"]);
    assert.deepEqual(ev.photos.map((p) => p.src), ["https://img.example/ok.webp"]);
  });

  it("非预期异常不向前端泄露内部信息", async () => {
    const { env } = setupRepo();
    const http = await (await getFunctions()).importShared("http");
    const res = http.handleApiError(new Error("secret internal detail"));
    const data = await res.json();
    assert.equal(res.status, 500);
    assert.doesNotMatch(data.error, /secret/);
    void env;
  });
});

describe("媒体接口", () => {
  it("只接受带内容哈希的照片路径", async () => {
    const { env } = setupRepo();
    for (const p of ["/api/media/2026/..%2f..%2fdata%2fmeta.json", "/api/media/2026/a.svg", "/api/media/%E0%A4%A"]) {
      const r = await call(env, "GET", p);
      assert.equal(r.status, 404, p);
    }
  });

  it("草稿里的新照片只有管理员能读取；发布后从主线读取，所有人可见", async () => {
    const { env } = setupRepo();
    const { cookie } = await login(env, ADMIN_CODE);
    const res = await call(env, "POST", "/api/events", {
      cookie,
      body: {
        event: { id: "2026-media", date: "2026", title: "媒体", branch: "main" },
        pendingPhotos: [{ dataUrl: fakeWebpDataUrl(9) }],
      },
    });
    const src = res.data.bundle.events.find((e) => e.id === "2026-media").photos[0].src;

    const asAdmin = await call(env, "GET", src, { cookie });
    assert.equal(asAdmin.status, 200);
    assert.match(asAdmin.headers.get("Cache-Control"), /private/);
    assert.equal((await call(env, "GET", src)).status, 404, "访客看不到未发布的照片");

    await call(env, "POST", "/api/draft", { cookie, body: { action: "publish" } });
    const pub = await call(env, "GET", src);
    assert.equal(pub.status, 200);
    assert.equal(pub.headers.get("Content-Type"), "image/webp");
  });

});
