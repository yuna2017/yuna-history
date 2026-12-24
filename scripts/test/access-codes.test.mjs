// 投稿码签发与撤销：只有管理员能操作，明文只返回一次，撤销 / 过期后立即失效。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ADMIN_CODE, CONTRIB_CODE, CONTRIB_CODE_ID, call, login, seedIssuedCode, setupRepo } from "./helpers.mjs";

async function issue(env, cookie, body = {}) {
  return call(env, "POST", "/api/access-codes", {
    cookie,
    body: { label: "第 6 届校友群", name: "校友", allowCustomName: true, expiresInDays: 30, ...body },
  });
}

describe("投稿码签发", () => {
  it("管理员签发后可用于登录，角色为投稿者；明文不落 KV", async () => {
    const { env } = setupRepo();
    const admin = await login(env, ADMIN_CODE);
    const res = await issue(env, admin.cookie);
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.match(res.data.code, /^YUNA(-[0-9A-Z]{4}){5}$/);
    assert.equal("hash" in res.data.record, false);

    const dump = JSON.stringify([...env.AUTH_KV.store]);
    assert.equal(dump.includes(res.data.code), false, "KV 里只有摘要");

    const contrib = await login(env, res.data.code, "张三");
    assert.equal(contrib.status, 200);
    assert.equal(contrib.data.user.role, "contributor");
    assert.equal(contrib.data.user.name, "张三");
    assert.equal(contrib.data.user.label, "第 6 届校友群");
  });

  it("输入时忽略大小写与空格", async () => {
    const { env } = setupRepo();
    const admin = await login(env, ADMIN_CODE);
    const { data } = await issue(env, admin.cookie);
    const messy = ` ${data.code.toLowerCase().replace(/-/g, " - ")} `;
    const res = await login(env, messy);
    assert.equal(res.status, 200);
  });

  it("不允许自填署名时使用默认署名", async () => {
    const { env } = setupRepo();
    const admin = await login(env, ADMIN_CODE);
    const { data } = await issue(env, admin.cookie, { allowCustomName: false, name: "校友" });
    const res = await login(env, data.code, "冒名");
    assert.equal(res.data.user.name, "校友");
  });

  it("列表只返回有效投稿码，不含摘要", async () => {
    const { env } = setupRepo();
    const admin = await login(env, ADMIN_CODE);
    await issue(env, admin.cookie, { label: "甲" });
    await issue(env, admin.cookie, { label: "乙", expiresInDays: null });
    const list = await call(env, "GET", "/api/access-codes", { cookie: admin.cookie });
    assert.equal(list.status, 200);
    const labels = list.data.codes.map((c) => c.label);
    assert.ok(labels.includes("甲") && labels.includes("乙") && labels.includes("测试投稿码"));
    assert.ok(list.data.codes.every((c) => !("hash" in c)));
    assert.equal(list.data.codes.find((c) => c.label === "乙").expiresAt, null);
  });

  it("投稿者和未登录用户不能签发、列出或撤销", async () => {
    const { env } = setupRepo();
    const contrib = await login(env, CONTRIB_CODE);
    assert.equal((await issue(env, contrib.cookie)).status, 403);
    assert.equal((await call(env, "GET", "/api/access-codes", { cookie: contrib.cookie })).status, 403);
    assert.equal((await call(env, "DELETE", `/api/access-codes/${CONTRIB_CODE_ID}`, { cookie: contrib.cookie })).status, 403);
    assert.equal((await issue(env, undefined)).status, 401);
  });

  it("非法有效期与空备注被拒绝", async () => {
    const { env } = setupRepo();
    const admin = await login(env, ADMIN_CODE);
    assert.equal((await issue(env, admin.cookie, { expiresInDays: 3650 })).status, 400);
    assert.equal((await issue(env, admin.cookie, { label: "  " })).status, 400);
  });

  it("未绑定 AUTH_KV 时无法签发，管理员码仍可登录", async () => {
    const { env } = setupRepo();
    delete env.AUTH_KV;
    const admin = await login(env, ADMIN_CODE);
    assert.equal(admin.status, 200);
    const me = await call(env, "GET", "/api/auth/me", { cookie: admin.cookie });
    assert.equal(me.data.codeIssuing, false);
    assert.equal((await issue(env, admin.cookie)).status, 503);
  });
});

describe("投稿码撤销与过期", () => {
  it("撤销后已登录的会话立即失效，且无法再登录", async () => {
    const { env } = setupRepo();
    const contrib = await login(env, CONTRIB_CODE);
    assert.equal((await call(env, "GET", "/api/auth/me", { cookie: contrib.cookie })).data.authenticated, true);

    const admin = await login(env, ADMIN_CODE);
    const del = await call(env, "DELETE", `/api/access-codes/${CONTRIB_CODE_ID}`, { cookie: admin.cookie });
    assert.equal(del.status, 200);

    assert.equal((await call(env, "GET", "/api/auth/me", { cookie: contrib.cookie })).data.authenticated, false);
    const write = await call(env, "POST", "/api/events", {
      cookie: contrib.cookie,
      body: { event: { id: "2026-after-revoke", date: "2026", title: "撤销后", branch: "main" } },
    });
    assert.equal(write.status, 401);
    assert.equal((await login(env, CONTRIB_CODE)).status, 401);
    assert.equal([...env.AUTH_KV.store.keys()].some((k) => k.startsWith("code:") || k.startsWith("hash:")), false, "记录与摘要索引都已删除");
  });

  it("重复撤销返回 404", async () => {
    const { env } = setupRepo();
    const admin = await login(env, ADMIN_CODE);
    await call(env, "DELETE", `/api/access-codes/${CONTRIB_CODE_ID}`, { cookie: admin.cookie });
    const again = await call(env, "DELETE", `/api/access-codes/${CONTRIB_CODE_ID}`, { cookie: admin.cookie });
    assert.equal(again.status, 404);
  });

  it("过期的投稿码不能登录，已有会话随之失效", async () => {
    const { env } = setupRepo();
    const code = "YUNA-TEST-AAAA-BBBB-CCCC-0002";
    const id = "00000000000000b2";
    seedIssuedCode(env.AUTH_KV, code, { id, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const contrib = await login(env, code);
    assert.equal(contrib.status, 200);
    const [, payload] = contrib.cookie.match(/=([^.]+)\./);
    const exp = JSON.parse(Buffer.from(payload, "base64url").toString()).exp;
    assert.ok(exp <= Math.floor(Date.now() / 1000) + 61, "会话有效期不超过投稿码有效期");

    seedIssuedCode(env.AUTH_KV, code, { id, expiresAt: new Date(Date.now() - 1000).toISOString() });
    assert.equal((await call(env, "GET", "/api/auth/me", { cookie: contrib.cookie })).data.authenticated, false);
    assert.equal((await login(env, code)).status, 401);
  });

  it("投稿码会话不能冒充管理员会话（指纹前缀区分来源）", async () => {
    const { env } = setupRepo();
    const contrib = await login(env, CONTRIB_CODE);
    const res = await call(env, "GET", "/api/prs", { cookie: contrib.cookie });
    assert.equal(res.status, 403);
  });
});
