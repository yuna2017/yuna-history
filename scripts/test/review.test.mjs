// 审核详情与预览：投稿内容、主线现有版本、合并预检、投稿分支上的照片预览。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ADMIN_CODE, CONTRIB_CODE, call, fakeWebpDataUrl, login, draftBundle, setupRepo } from "./helpers.mjs";

const newEvent = (over = {}) => ({ id: "2026-review-node", date: "2026.04", title: "待审核节点", branch: "east-102", ...over });

async function submit(env, body, method = "POST", path = "/api/events") {
  const contrib = await login(env, CONTRIB_CODE, "校友小王");
  const res = await call(env, method, path, { cookie: contrib.cookie, body });
  assert.equal(res.data.mode, "pr", JSON.stringify(res.data));
  return res.data.pr.number;
}

describe("审核详情", () => {
  it("新增投稿：返回清洗后的节点、新照片、无问题，预览 bundle 含该节点", async () => {
    const { env } = setupRepo();
    const n = await submit(env, { event: newEvent(), pendingPhotos: [{ dataUrl: fakeWebpDataUrl(11) }] });
    const admin = await login(env, ADMIN_CODE);
    const res = await call(env, "GET", `/api/prs/${n}`, { cookie: admin.cookie });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const d = res.data.submission;
    assert.equal(d.action, "create");
    assert.equal(d.actor, "校友小王");
    assert.equal(d.event.title, "待审核节点");
    assert.equal(d.currentEvent, null);
    assert.equal(d.newPhotos.length, 1);
    assert.deepEqual(d.problems, []);
    assert.ok(d.previewBundle.events.some((e) => e.id === "2026-review-node"));
  });

  it("修改投稿：带出主线现有版本；投稿后主线又被改过时给出警告", async () => {
    const { gh, env } = setupRepo();
    const original = draftBundle(gh).events.find((e) => e.id === "2020-cloud-collab");
    const n = await submit(env, { event: { ...original, summary: "投稿者的修改" } }, "PUT", "/api/events/2020-cloud-collab");
    const admin = await login(env, ADMIN_CODE);

    let d = (await call(env, "GET", `/api/prs/${n}`, { cookie: admin.cookie })).data.submission;
    assert.equal(d.action, "update");
    assert.equal(d.currentEvent.summary, original.summary);
    assert.deepEqual(d.warnings, []);

    await call(env, "PUT", "/api/events/2020-cloud-collab", { cookie: admin.cookie, body: { event: { ...original, title: "管理员改了标题" } } });
    d = (await call(env, "GET", `/api/prs/${n}`, { cookie: admin.cookie })).data.submission;
    assert.equal(d.warnings.length, 1);
    assert.match(d.warnings[0], /又被修改过/);
  });

  it("投稿所在分支被删除后，预检报出问题且不返回预览 bundle", async () => {
    const { gh, env } = setupRepo();
    const admin = await login(env, ADMIN_CODE);
    const branches = draftBundle(gh).branches;
    await call(env, "PUT", "/api/branches", {
      cookie: admin.cookie,
      body: { branches: [...branches, { id: "north-205", name: "北区 205", parentBranch: "main" }] },
    });
    // 投稿者看的是主线，新分支发布后才能被投稿引用
    await call(env, "POST", "/api/draft", { cookie: admin.cookie, body: { action: "publish" } });
    const n = await submit(env, { event: newEvent({ branch: "north-205" }) });
    await call(env, "PUT", "/api/branches", { cookie: admin.cookie, body: { branches } });

    const d = (await call(env, "GET", `/api/prs/${n}`, { cookie: admin.cookie })).data.submission;
    assert.equal(d.problems.length, 1);
    assert.match(d.problems[0], /north-205/);
    assert.equal(d.previewBundle, null);
  });

  it("投稿者不能查看审核详情", async () => {
    const { env } = setupRepo();
    const n = await submit(env, { event: newEvent() });
    const contrib = await login(env, CONTRIB_CODE);
    assert.equal((await call(env, "GET", `/api/prs/${n}`, { cookie: contrib.cookie })).status, 403);
  });

  it("已合并的投稿返回 409", async () => {
    const { env } = setupRepo();
    const n = await submit(env, { event: newEvent() });
    const admin = await login(env, ADMIN_CODE);
    await call(env, "POST", `/api/prs/${n}`, { cookie: admin.cookie, body: { action: "merge" } });
    assert.equal((await call(env, "GET", `/api/prs/${n}`, { cookie: admin.cookie })).status, 409);
  });
});

describe("审核预览照片", () => {
  it("管理员可读取投稿分支上的新照片；投稿者与非法路径被拒绝", async () => {
    const { env } = setupRepo();
    const n = await submit(env, { event: newEvent(), pendingPhotos: [{ dataUrl: fakeWebpDataUrl(12) }] });
    const admin = await login(env, ADMIN_CODE);
    const d = (await call(env, "GET", `/api/prs/${n}`, { cookie: admin.cookie })).data.submission;
    const rel = d.newPhotos[0];

    const ok = await call(env, "GET", `/api/prs/${n}/media/${rel}`, { cookie: admin.cookie });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("Content-Type"), "image/webp");
    assert.match(ok.headers.get("Cache-Control"), /private/);

    // 未合并前主线读不到
    assert.equal((await call(env, "GET", `/api/media/${rel}`)).status, 404);

    const contrib = await login(env, CONTRIB_CODE);
    assert.equal((await call(env, "GET", `/api/prs/${n}/media/${rel}`, { cookie: contrib.cookie })).status, 403);
    assert.equal((await call(env, "GET", `/api/prs/${n}/media/..%2f..%2fdata%2fmeta.json`, { cookie: admin.cookie })).status, 404);
  });
});
