// 草稿与发布、照片墙：管理员的改动先进草稿，发布时合成一个主线提交；照片墙的上传、投稿、审核与清理。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { composeTimelineBundle } from "../build-bundle.mjs";
import { materializeTree } from "../lib/mock-github.mjs";
import {
  ADMIN_CODE,
  CONTRIB_CODE,
  call,
  draftBundle,
  draftFile,
  fakeWebpDataUrl,
  login,
  mainBundle,
  mainFile,
  publish,
  setupRepo,
} from "./helpers.mjs";

const ev = (id, over = {}) => ({ id, date: "2026.03", title: `节点 ${id}`, branch: "main", ...over });

function firstParentLog(gh, ref) {
  const out = [];
  let sha = gh.refs.get(ref);
  while (sha) {
    const c = gh.commits.get(sha);
    out.push({ sha, ...c });
    sha = c.parents[0];
  }
  return out;
}

async function adminSetup() {
  const ctx = setupRepo();
  const admin = await login(ctx.env, ADMIN_CODE);
  return { ...ctx, cookie: admin.cookie };
}

describe("草稿与发布", () => {
  it("多次保存只进草稿；发布后主线只多一个提交，提交说明列出全部改动", async () => {
    const { gh, env, cookie } = await adminSetup();
    const mainBefore = gh.refs.get("main");

    await call(env, "POST", "/api/events", { cookie, body: { event: ev("2026-a") } });
    await call(env, "POST", "/api/events", { cookie, body: { event: ev("2026-b") } });
    const founding = draftBundle(gh).events.find((e) => e.id === "2017-founding");
    await call(env, "PUT", "/api/events/2017-founding", { cookie, body: { event: { ...founding, summary: "改过的摘要" } } });
    await call(env, "DELETE", "/api/events/2019-102-first-deploy", { cookie });
    assert.equal(gh.refs.get("main"), mainBefore, "发布前主线不动");

    const summary = await call(env, "GET", "/api/draft", { cookie });
    assert.equal(summary.status, 200);
    const keys = summary.data.changes.map((c) => `${c.action}:${c.key}`).sort();
    assert.deepEqual(keys, ["add:event:2026-a", "add:event:2026-b", "modify:event:2017-founding", "remove:event:2019-102-first-deploy"]);

    const res = await publish(env, cookie, "春季整理");
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const log = firstParentLog(gh, "main");
    assert.equal(log[1].sha, mainBefore, "主线只多一个提交");
    assert.deepEqual(log[0].parents, [mainBefore], "发布提交只有一个父提交");
    assert.match(log[0].message, /^publish: 春季整理/);
    assert.match(log[0].message, /新增节点：2026\.03 节点 2026-a/);
    assert.match(log[0].message, /删除节点/);

    assert.ok(mainFile(gh, "data/events/2026-a.json"));
    assert.equal(mainFile(gh, "data/events/2019-102-first-deploy.json"), null);
    assert.equal(mainBundle(gh).events.find((e) => e.id === "2017-founding").summary, "改过的摘要");

    const after = await call(env, "GET", "/api/draft", { cookie });
    assert.deepEqual(after.data.changes, [], "发布后草稿清零");
  });

  it("访客看主线，管理员可读草稿；投稿者读不到草稿", async () => {
    const { env, cookie } = await adminSetup();
    await call(env, "POST", "/api/events", { cookie, body: { event: ev("2026-draft-only") } });
    const pub = await call(env, "GET", "/api/timeline?fresh=1");
    assert.ok(!pub.data.bundle.events.some((e) => e.id === "2026-draft-only"));
    const draft = await call(env, "GET", "/api/timeline?draft=1", { cookie });
    assert.equal(draft.data.source, "draft");
    assert.ok(draft.data.bundle.events.some((e) => e.id === "2026-draft-only"));
    const contrib = await login(env, CONTRIB_CODE);
    assert.equal((await call(env, "GET", "/api/timeline?draft=1", { cookie: contrib.cookie })).status, 403);
    assert.equal((await call(env, "GET", "/api/draft", { cookie: contrib.cookie })).status, 403);
  });

  it("撤销单项：新增被撤掉、删除被恢复（连同照片）、修改回到原样", async () => {
    const { gh, env, cookie } = await adminSetup();
    // 先发布一个带照片的节点，作为“主线上已有”的内容
    await call(env, "POST", "/api/events", {
      cookie,
      body: { event: ev("2026-with-photo"), pendingPhotos: [{ dataUrl: fakeWebpDataUrl(21) }] },
    });
    await publish(env, cookie);
    const photoSrc = mainBundle(gh).events.find((e) => e.id === "2026-with-photo").photos[0].src;
    const photoPath = `public/assets/photos/${photoSrc.slice(11)}`;

    await call(env, "POST", "/api/events", { cookie, body: { event: ev("2026-new") } });
    await call(env, "DELETE", "/api/events/2026-with-photo", { cookie });
    assert.equal(gh.readFile("draft", photoPath), null, "删除节点时照片在草稿里被清理");
    const founding = draftBundle(gh).events.find((e) => e.id === "2017-founding");
    await call(env, "PUT", "/api/events/2017-founding", { cookie, body: { event: { ...founding, title: "临时标题" } } });

    for (const key of ["event:2026-new", "event:2026-with-photo", "event:2017-founding"]) {
      const r = await call(env, "POST", "/api/draft", { cookie, body: { action: "revert", key } });
      assert.equal(r.status, 200, `${key}: ${JSON.stringify(r.data)}`);
    }
    assert.equal(draftFile(gh, "data/events/2026-new.json"), null);
    assert.ok(draftFile(gh, "data/events/2026-with-photo.json"));
    assert.ok(gh.readFile("draft", photoPath), "照片随节点恢复");
    assert.equal(draftBundle(gh).events.find((e) => e.id === "2017-founding").title, founding.title);
    assert.deepEqual((await call(env, "GET", "/api/draft", { cookie })).data.changes, []);
  });

  it("放弃全部草稿：草稿回到主线", async () => {
    const { gh, env, cookie } = await adminSetup();
    await call(env, "POST", "/api/events", { cookie, body: { event: ev("2026-x") } });
    const r = await call(env, "POST", "/api/draft", { cookie, body: { action: "discard" } });
    assert.equal(r.status, 200);
    assert.equal(gh.refs.get("draft"), gh.refs.get("main"));
    assert.equal(draftFile(gh, "data/events/2026-x.json"), null);
  });

  it("主线在草稿之外被改过：不同文件自动合并，bundle 与 CI 重建结果一致", async () => {
    const { gh, env, cookie } = await adminSetup();
    await call(env, "POST", "/api/events", { cookie, body: { event: ev("2026-from-draft") } });

    // 模拟有人直接在 GitHub 上改了另一个节点文件（CI 随后重建了 bundle）
    const other = JSON.parse(mainFile(gh, "data/events/2020-cloud-collab.json"));
    other.title = "直接在 GitHub 上改的标题";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yuna-pub-"));
    materializeTree(gh, dir, null, gh.refs.get("main"));
    fs.writeFileSync(path.join(dir, "data/events/2020-cloud-collab.json"), JSON.stringify(other, null, 2) + "\n");
    gh.commitFiles("main", {
      "data/events/2020-cloud-collab.json": JSON.stringify(other, null, 2) + "\n",
      "public/data/timeline.bundle.json": composeTimelineBundle(dir).text,
    }, "direct edit");

    const res = await publish(env, cookie);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const b = mainBundle(gh);
    assert.ok(b.events.some((e) => e.id === "2026-from-draft"), "草稿改动已发布");
    assert.equal(b.events.find((e) => e.id === "2020-cloud-collab").title, "直接在 GitHub 上改的标题", "主线上的改动保留");

    const check = fs.mkdtempSync(path.join(os.tmpdir(), "yuna-pub-check-"));
    materializeTree(gh, check, null, gh.refs.get("main"));
    assert.equal(composeTimelineBundle(check).text, mainFile(gh, "public/data/timeline.bundle.json"));
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(check, { recursive: true, force: true });
  });

  it("主线与草稿改了同一个文件：发布停止并列出冲突文件，主线不变", async () => {
    const { gh, env, cookie } = await adminSetup();
    const founding = draftBundle(gh).events.find((e) => e.id === "2017-founding");
    await call(env, "PUT", "/api/events/2017-founding", { cookie, body: { event: { ...founding, title: "草稿标题" } } });
    gh.commitFiles("main", {
      "data/events/2017-founding.json": JSON.stringify({ ...founding, title: "主线标题" }, null, 2) + "\n",
    }, "direct edit");
    const mainBefore = gh.refs.get("main");

    const res = await publish(env, cookie);
    assert.equal(res.status, 409);
    assert.equal(res.data.code, "publish-conflict");
    assert.deepEqual(res.data.conflicts, ["data/events/2017-founding.json"]);
    assert.equal(gh.refs.get("main"), mainBefore);
  });

  it("发布时有人往草稿里保存：本轮作废重来，保存的内容不丢", async () => {
    const { gh, env, cookie } = await adminSetup();
    await call(env, "POST", "/api/events", { cookie, body: { event: ev("2026-first") } });
    let injected = false;
    gh.beforeRefUpdate = async (branch) => {
      if (branch !== "draft" || injected) return;
      injected = true;
      gh.commitFiles("draft", { "data/events/2026-sneaky.json": JSON.stringify(ev("2026-sneaky"), null, 2) + "\n" }, "concurrent save");
    };
    const res = await publish(env, cookie);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.ok(mainFile(gh, "data/events/2026-first.json"));
    assert.ok(mainFile(gh, "data/events/2026-sneaky.json"), "并发保存的内容一起发布");
  });

  it("草稿为空时发布返回 400", async () => {
    const { env, cookie } = await adminSetup();
    assert.equal((await publish(env, cookie)).status, 400);
  });
});

describe("照片墙", () => {
  const upload = (env, cookie, photos, extra = {}) =>
    call(env, "POST", "/api/gallery", { cookie, body: { date: "2019.06", branch: "east-102", photos, ...extra } });

  it("管理员上传多张照片：每张一个条目，进入草稿，发布后出现在主线", async () => {
    const { gh, env, cookie } = await adminSetup();
    const res = await upload(env, cookie, [
      { dataUrl: fakeWebpDataUrl(31), caption: "102 门口合影" },
      { dataUrl: fakeWebpDataUrl(32), caption: "第一次招新", credit: "小李" },
    ], { eventId: "2019-102-first-deploy" });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.mode, "draft");
    const gallery = draftBundle(gh).gallery;
    assert.equal(gallery.length, 2);
    for (const g of gallery) {
      assert.equal(g.year, 2019);
      assert.equal(g.branch, "east-102");
      assert.equal(g.eventId, "2019-102-first-deploy");
      assert.ok(draftFile(gh, `data/gallery/${g.id}.json`));
      assert.ok(gh.readFile("draft", `public/assets/photos/${g.src.slice(11)}`));
    }
    assert.equal(gallery.find((g) => g.caption === "第一次招新").credit, "小李");

    const changes = (await call(env, "GET", "/api/draft", { cookie })).data.changes;
    assert.equal(changes.filter((c) => c.type === "gallery").length, 2);
    await publish(env, cookie);
    assert.equal(mainBundle(gh).gallery.length, 2);
  });

  it("缺少说明、日期或照片时拒绝", async () => {
    const { env, cookie } = await adminSetup();
    assert.equal((await upload(env, cookie, [{ dataUrl: fakeWebpDataUrl(33) }])).status, 400);
    assert.equal((await upload(env, cookie, [{ dataUrl: fakeWebpDataUrl(33), caption: "x" }], { date: "" })).status, 400);
    assert.equal((await upload(env, cookie, [])).status, 400);
    assert.equal((await upload(env, cookie, [{ dataUrl: fakeWebpDataUrl(33), caption: "x" }], { branch: "no-such" })).status, 400);
  });

  it("修改说明与删除；删除时照片文件一并清理", async () => {
    const { gh, env, cookie } = await adminSetup();
    await upload(env, cookie, [{ dataUrl: fakeWebpDataUrl(34), caption: "原说明" }]);
    const g = draftBundle(gh).gallery[0];
    const put = await call(env, "PUT", `/api/gallery/${g.id}`, { cookie, body: { item: { caption: "新说明", date: "2020" } } });
    assert.equal(put.status, 200, JSON.stringify(put.data));
    const updated = draftBundle(gh).gallery[0];
    assert.equal(updated.caption, "新说明");
    assert.equal(updated.year, 2020);
    assert.equal(updated.src, g.src, "照片地址不变");

    const del = await call(env, "DELETE", `/api/gallery/${g.id}`, { cookie });
    assert.equal(del.status, 200);
    assert.equal(draftBundle(gh).gallery.length, 0);
    assert.equal(gh.readFile("draft", `public/assets/photos/${g.src.slice(11)}`), null);
  });

  it("投稿者上传生成 PR；审核详情列出照片；通过后进入草稿", async () => {
    const { gh, env, cookie } = await adminSetup();
    const contrib = await login(env, CONTRIB_CODE, "校友小王");
    const res = await upload(env, contrib.cookie, [
      { dataUrl: fakeWebpDataUrl(35), caption: "毕业前最后一次值班" },
      { dataUrl: fakeWebpDataUrl(36), caption: "值班表" },
    ]);
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.mode, "pr");
    assert.equal(draftBundle(gh).gallery.length, 0);

    const list = (await call(env, "GET", "/api/prs", { cookie })).data.prs;
    assert.equal(list[0].kind, "gallery");
    assert.equal(list[0].photoCount, 2);
    assert.equal(list[0].label, "毕业前最后一次值班");

    const n = res.data.pr.number;
    const d = (await call(env, "GET", `/api/prs/${n}`, { cookie })).data.submission;
    assert.equal(d.kind, "gallery");
    assert.equal(d.gallery.length, 2);
    assert.equal(d.gallery[0].credit, "校友小王", "供图人默认是投稿人署名");
    assert.equal(d.newPhotos.length, 2);
    assert.equal(d.previewBundle.gallery.length, 2);
    const photo = await call(env, "GET", `/api/prs/${n}/media/${d.newPhotos[0]}`, { cookie });
    assert.equal(photo.status, 200);

    const merged = await call(env, "POST", `/api/prs/${n}`, { cookie, body: { action: "merge" } });
    assert.equal(merged.status, 200, JSON.stringify(merged.data));
    assert.equal(draftBundle(gh).gallery.length, 2);
    for (const g of draftBundle(gh).gallery) assert.ok(gh.readFile("draft", `public/assets/photos/${g.src.slice(11)}`));
  });

  it("投稿者不能修改或删除照片墙照片", async () => {
    const { gh, env, cookie } = await adminSetup();
    await upload(env, cookie, [{ dataUrl: fakeWebpDataUrl(37), caption: "x" }]);
    const id = draftBundle(gh).gallery[0].id;
    const contrib = await login(env, CONTRIB_CODE);
    assert.equal((await call(env, "PUT", `/api/gallery/${id}`, { cookie: contrib.cookie, body: { item: { caption: "y" } } })).status, 403);
    assert.equal((await call(env, "DELETE", `/api/gallery/${id}`, { cookie: contrib.cookie })).status, 403);
  });

  it("照片墙投稿 PR 的条目指向不在 PR 里的照片时拒绝合并", async () => {
    const { gh, env, cookie } = await adminSetup();
    const contrib = await login(env, CONTRIB_CODE);
    const res = await upload(env, contrib.cookie, [{ dataUrl: fakeWebpDataUrl(38), caption: "x" }]);
    const branch = res.data.pr.branch;
    const file = [...gh.treeOf(gh.refs.get(branch)).keys()].find((p) => p.startsWith("data/gallery/"));
    const item = JSON.parse(gh.readFile(branch, file).toString());
    item.src = "/api/media/2017/2017-founding-deadbeef.webp";
    gh.commitFiles(branch, { [file]: JSON.stringify(item) }, "tamper");
    const merged = await call(env, "POST", `/api/prs/${res.data.pr.number}`, { cookie, body: { action: "merge" } });
    assert.equal(merged.status, 400);
    assert.match(merged.data.error, /没有对应的照片文件/);
  });

  it("删除节点不会误删照片墙引用的照片；发布后的 bundle 与 CI 重建一致", async () => {
    const { gh, env, cookie } = await adminSetup();
    await upload(env, cookie, [{ dataUrl: fakeWebpDataUrl(39), caption: "墙上的照片" }]);
    const g = draftBundle(gh).gallery[0];
    await call(env, "DELETE", "/api/events/2019-102-first-deploy", { cookie });
    assert.ok(gh.readFile("draft", `public/assets/photos/${g.src.slice(11)}`));

    await publish(env, cookie);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yuna-gal-"));
    materializeTree(gh, dir, null, gh.refs.get("main"));
    assert.equal(composeTimelineBundle(dir).text, mainFile(gh, "public/data/timeline.bundle.json"));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
