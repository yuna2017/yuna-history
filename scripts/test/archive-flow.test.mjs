// 存档写入流程回归：管理员直写、投稿 PR、审核合并、并发冲突、照片清理。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CONTRIB_CODE, ADMIN_CODE, call, fakeWebpDataUrl, login, draftBundle, draftFile, publish, setupRepo } from "./helpers.mjs";

const baseEvent = (over = {}) => ({
  id: "2026-test-node",
  date: "2026.04.01",
  title: "测试节点",
  branch: "main",
  summary: "回归测试用节点",
  ...over,
});

function commitCount(gh) {
  return gh.requestLog.filter((l) => l === "POST /repos/yuna2017/yuna-history/git/commits").length;
}

describe("管理员写入草稿", () => {
  it("事件拆片、照片与 bundle 在同一次草稿提交里落地，主线不变", async () => {
    const { gh, env } = setupRepo();
    const { cookie } = await login(env, ADMIN_CODE);
    const before = commitCount(gh);

    const res = await call(env, "POST", "/api/events", {
      cookie,
      body: { event: baseEvent(), pendingPhotos: [{ dataUrl: fakeWebpDataUrl(1), caption: "合照" }] },
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.mode, "draft");
    assert.equal(commitCount(gh) - before, 1, "只产生一个提交");

    assert.equal(res.data.mode, "draft");
    assert.equal(gh.refs.get("draft"), res.data.commit.sha);
    assert.equal(gh.readFile("main", "data/events/2026-test-node.json"), null, "主线不变");
    const ev = JSON.parse(draftFile(gh, "data/events/2026-test-node.json"));
    assert.equal(ev.photos.length, 1);
    const photoPath = `public/assets/photos/${ev.photos[0].src.slice("/api/media/".length)}`;
    assert.ok(gh.readFile("draft", photoPath), "照片已写入同一提交");
    assert.ok(draftBundle(gh).events.some((e) => e.id === "2026-test-node"), "bundle 已包含新节点");
  });

  it("删除节点时一并删除不再被引用的照片", async () => {
    const { gh, env } = setupRepo();
    const { cookie } = await login(env, ADMIN_CODE);
    await call(env, "POST", "/api/events", {
      cookie,
      body: { event: baseEvent(), pendingPhotos: [{ dataUrl: fakeWebpDataUrl(2) }] },
    });
    const ev = JSON.parse(draftFile(gh, "data/events/2026-test-node.json"));
    const photoPath = `public/assets/photos/${ev.photos[0].src.slice("/api/media/".length)}`;

    const res = await call(env, "DELETE", "/api/events/2026-test-node", { cookie });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(draftFile(gh, "data/events/2026-test-node.json"), null);
    assert.equal(gh.readFile("draft", photoPath), null, "孤立照片已删除");
    assert.ok(!draftBundle(gh).events.some((e) => e.id === "2026-test-node"));
  });

  it("编辑时移除的照片被清理，保留的照片不受影响", async () => {
    const { gh, env } = setupRepo();
    const { cookie } = await login(env, ADMIN_CODE);
    await call(env, "POST", "/api/events", {
      cookie,
      body: { event: baseEvent(), pendingPhotos: [{ dataUrl: fakeWebpDataUrl(3) }, { dataUrl: fakeWebpDataUrl(4) }] },
    });
    const ev = JSON.parse(draftFile(gh, "data/events/2026-test-node.json"));
    const [keep, drop] = ev.photos;

    const res = await call(env, "PUT", "/api/events/2026-test-node", {
      cookie,
      body: { event: { ...ev, photos: [keep] } },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.ok(gh.readFile("draft", `public/assets/photos/${keep.src.slice(11)}`));
    assert.equal(gh.readFile("draft", `public/assets/photos/${drop.src.slice(11)}`), null);
  });

  it("并发推送导致非快进时自动重试", async () => {
    const { gh, env } = setupRepo();
    const { cookie } = await login(env, ADMIN_CODE);
    let injected = false;
    gh.beforeRefUpdate = async (branch) => {
      if (branch !== "draft" || injected) return;
      injected = true;
      gh.commitFiles("draft", { "data/events/2017-founding.json": draftFile(gh, "data/events/2017-founding.json") + " " }, "concurrent");
    };

    const res = await call(env, "POST", "/api/events", { cookie, body: { event: baseEvent() } });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.ok(injected);
    const headCommit = gh.commits.get(gh.refs.get("draft"));
    assert.equal(gh.commits.get(headCommit.parents[0]).message, "concurrent", "基于并发提交重新生成");
  });

  it("bundle 超过 1MB 时仍能读取（走 raw 媒体类型）", async () => {
    const { gh, env } = setupRepo();
    const bundle = draftBundle(gh);
    bundle.events[0].details = Array.from({ length: 600 }, () => "长".repeat(1000));
    gh.commitFiles("main", { "public/data/timeline.bundle.json": JSON.stringify(bundle) }, "big");

    const res = await call(env, "GET", "/api/timeline?fresh=1");
    assert.equal(res.status, 200);
    assert.equal(res.data.source, "github");
  });

  it("投稿者不能删除节点", async () => {
    const { env } = setupRepo();
    const { cookie } = await login(env, CONTRIB_CODE);
    const res = await call(env, "DELETE", "/api/events/2017-founding", { cookie });
    assert.equal(res.status, 403);
  });
});

describe("投稿 PR 与审核", () => {
  async function submit(env, cookie, over = {}, photos = []) {
    return call(env, "POST", "/api/events", {
      cookie,
      body: { event: baseEvent(over), pendingPhotos: photos },
    });
  }

  it("投稿生成 PR；审核通过后节点与照片一次写入草稿，PR 留言并关闭，发布后进入主线", async () => {
    const { gh, env } = setupRepo();
    const contrib = await login(env, CONTRIB_CODE, "校友小王");
    const sub = await submit(env, contrib.cookie, {}, [{ dataUrl: fakeWebpDataUrl(5) }]);
    assert.equal(sub.status, 201, JSON.stringify(sub.data));
    assert.equal(sub.data.mode, "pr");
    assert.equal(draftFile(gh, "data/events/2026-test-node.json"), null, "审核前草稿不变");

    const admin = await login(env, ADMIN_CODE);
    const list = await call(env, "GET", "/api/prs", { cookie: admin.cookie });
    assert.equal(list.data.prs.length, 1);
    assert.equal(list.data.prs[0].actor, "校友小王");
    assert.equal(list.data.prs[0].kind, "event");
    assert.equal(list.data.prs[0].label, "测试节点");

    const merged = await call(env, "POST", `/api/prs/${sub.data.pr.number}`, {
      cookie: admin.cookie,
      body: { action: "merge" },
    });
    assert.equal(merged.status, 200, JSON.stringify(merged.data));

    const ev = JSON.parse(draftFile(gh, "data/events/2026-test-node.json"));
    assert.ok(gh.readFile("draft", `public/assets/photos/${ev.photos[0].src.slice(11)}`), "照片随审核写入草稿");
    assert.ok(draftBundle(gh).events.some((e) => e.id === "2026-test-node"));
    assert.equal(gh.readFile("main", "data/events/2026-test-node.json"), null, "发布前主线不变");
    assert.equal(gh.pulls[0].state, "closed");
    assert.match(gh.pulls[0].comments[0], /待发布草稿/);
    assert.equal(gh.refs.has(sub.data.pr.branch), false, "投稿分支已清理");
    assert.equal((await call(env, "GET", "/api/prs", { cookie: admin.cookie })).data.prs.length, 0);

    const pub = await publish(env, admin.cookie);
    assert.equal(pub.status, 200, JSON.stringify(pub.data));
    assert.ok(gh.readFile("main", "data/events/2026-test-node.json"), "发布后进入主线");
  });

  it("PR 分支被塞入非白名单文件时拒绝合并", async () => {
    const { gh, env } = setupRepo();
    const contrib = await login(env, CONTRIB_CODE);
    const sub = await submit(env, contrib.cookie);
    gh.commitFiles(sub.data.pr.branch, { "functions/api/evil.ts": "export const x = 1;" }, "tamper");

    const admin = await login(env, ADMIN_CODE);
    const res = await call(env, "POST", `/api/prs/${sub.data.pr.number}`, { cookie: admin.cookie, body: { action: "merge" } });
    assert.equal(res.status, 400);
    assert.match(res.data.error, /不允许的文件/);
  });

  it("PR 分支上的事件文件被手工改坏时按规则清洗", async () => {
    const { gh, env } = setupRepo();
    const contrib = await login(env, CONTRIB_CODE);
    const sub = await submit(env, contrib.cookie);
    const tampered = { ...baseEvent(), links: [{ label: "x", href: "javascript:alert(1)" }], id: "other-id" };
    gh.commitFiles(sub.data.pr.branch, { "data/events/2026-test-node.json": JSON.stringify(tampered) }, "tamper");

    const admin = await login(env, ADMIN_CODE);
    const res = await call(env, "POST", `/api/prs/${sub.data.pr.number}`, { cookie: admin.cookie, body: { action: "merge" } });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const ev = JSON.parse(draftFile(gh, "data/events/2026-test-node.json"));
    assert.equal(ev.id, "2026-test-node", "id 以文件名为准");
    assert.deepEqual(ev.links, []);
  });

  it("关闭投稿会留言并删除分支", async () => {
    const { gh, env } = setupRepo();
    const contrib = await login(env, CONTRIB_CODE);
    const sub = await submit(env, contrib.cookie);
    const admin = await login(env, ADMIN_CODE);
    const res = await call(env, "POST", `/api/prs/${sub.data.pr.number}`, {
      cookie: admin.cookie,
      body: { action: "close", reason: "信息待核实" },
    });
    assert.equal(res.status, 200);
    assert.equal(gh.pulls[0].state, "closed");
    assert.match(gh.pulls[0].comments[0], /信息待核实/);
    assert.equal(gh.refs.has(sub.data.pr.branch), false);
  });

  it("投稿编辑不存在的节点返回 404，新增已存在的 id 返回 409", async () => {
    const { env } = setupRepo();
    const contrib = await login(env, CONTRIB_CODE);
    const upd = await call(env, "PUT", "/api/events/no-such-node", { cookie: contrib.cookie, body: { event: baseEvent() } });
    assert.equal(upd.status, 404);
    const dup = await submit(env, contrib.cookie, { id: "2017-founding" });
    assert.equal(dup.status, 409);
  });
});

describe("分支与元信息", () => {
  it("删除仍被事件引用的分支会被拒绝", async () => {
    const { gh, env } = setupRepo();
    const { cookie } = await login(env, ADMIN_CODE);
    const branches = draftBundle(gh).branches.filter((b) => b.id !== "east-102");
    const res = await call(env, "PUT", "/api/branches", { cookie, body: { branches } });
    assert.equal(res.status, 400);
  });

  it("meta.json 与 bundle 写入同一份合并结果，危险链接被过滤", async () => {
    const { gh, env } = setupRepo();
    const { cookie } = await login(env, ADMIN_CODE);
    const current = draftBundle(gh);
    const res = await call(env, "PUT", "/api/meta", {
      cookie,
      body: {
        version: 2,
        meta: { subtitle: "新的副标题", siteLinks: [{ label: "坏链接", href: "javascript:alert(1)" }] },
        eras: current.eras,
      },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const file = JSON.parse(draftFile(gh, "data/meta.json"));
    assert.equal(file.meta.subtitle, "新的副标题");
    assert.equal(file.meta.organization, current.meta.organization, "未提交的字段保留");
    assert.deepEqual(file.meta.siteLinks, []);
    assert.deepEqual(draftBundle(gh).meta, file.meta);
  });
});

describe("bundle 与 data/ 一致性", () => {
  it("线上写入产生的 bundle 与 CI 从 data/ 重建的结果逐字节相同", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { composeTimelineBundle } = await import("../build-bundle.mjs");
    const { materializeTree } = await import("../lib/mock-github.mjs");

    const { gh, env } = setupRepo();
    const { cookie } = await login(env, ADMIN_CODE);
    // 同一 sortKey 的两个节点，验证排序稳定
    await call(env, "POST", "/api/events", { cookie, body: { event: baseEvent({ id: "2026-b", sortKey: "2026-04-01-01" }) } });
    await call(env, "POST", "/api/events", { cookie, body: { event: baseEvent({ id: "2026-a", sortKey: "2026-04-01-01" }) } });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yuna-history-bundle-"));
    materializeTree(gh, dir, null, gh.refs.get("draft"));
    const rebuilt = composeTimelineBundle(dir).text;
    assert.equal(rebuilt, draftFile(gh, "public/data/timeline.bundle.json"));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("编辑一致性", () => {
  it("修改日期后排序键与年份跟着更新，节点移动到新位置", async () => {
    const { gh, env } = setupRepo();
    const { cookie } = await login(env, ADMIN_CODE);
    const ev = draftBundle(gh).events.find((e) => e.id === "2018-open-classes");
    const res = await call(env, "PUT", "/api/events/2018-open-classes", {
      cookie,
      body: { event: { ...ev, date: "2024.09" } },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const saved = JSON.parse(draftFile(gh, "data/events/2018-open-classes.json"));
    assert.equal(saved.sortKey, "2024-09-01-01");
    assert.equal(saved.year, 2024);
  });

  it("同日序号在改日期时保留；与日期一致的自定义排序键不被改动", async () => {
    const { gh, env } = setupRepo();
    const { cookie } = await login(env, ADMIN_CODE);
    const ev = draftBundle(gh).events.find((e) => e.id === "2017-east-102");
    let res = await call(env, "PUT", "/api/events/2017-east-102", { cookie, body: { event: { ...ev, date: "2017.09.01" } } });
    assert.equal(JSON.parse(draftFile(gh, "data/events/2017-east-102.json")).sortKey, "2017-09-01-02");

    const ev2 = draftBundle(gh).events.find((e) => e.id === "2022-west-503");
    res = await call(env, "PUT", "/api/events/2022-west-503", { cookie, body: { event: { ...ev2, sortKey: "2022-03-01-05" } } });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(draftFile(gh, "data/events/2022-west-503.json")).sortKey, "2022-03-01-05");
  });

  it("编辑期间节点被他人修改时返回 409，不覆盖对方的改动", async () => {
    const { gh, env } = setupRepo();
    const { cookie } = await login(env, ADMIN_CODE);
    const original = draftBundle(gh).events.find((e) => e.id === "2020-cloud-collab");

    const first = await call(env, "PUT", "/api/events/2020-cloud-collab", {
      cookie,
      body: { event: { ...original, title: "A 的修改" }, baseEvent: original },
    });
    assert.equal(first.status, 200);

    const second = await call(env, "PUT", "/api/events/2020-cloud-collab", {
      cookie,
      body: { event: { ...original, summary: "B 的修改" }, baseEvent: original },
    });
    assert.equal(second.status, 409);
    assert.equal(second.data.code, "edit-conflict");
    assert.equal(JSON.parse(draftFile(gh, "data/events/2020-cloud-collab.json")).title, "A 的修改");
  });

  it("基于最新内容的编辑正常保存（字段顺序不同也不算冲突）", async () => {
    const { gh, env } = setupRepo();
    const { cookie } = await login(env, ADMIN_CODE);
    const current = draftBundle(gh).events.find((e) => e.id === "2020-cloud-collab");
    const reordered = Object.fromEntries(Object.entries(current).reverse());
    const res = await call(env, "PUT", "/api/events/2020-cloud-collab", {
      cookie,
      body: { event: { ...current, title: "新标题" }, baseEvent: reordered },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
  });
});
