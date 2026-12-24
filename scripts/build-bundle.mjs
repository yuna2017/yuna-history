// 合并 data/ 拆片生成 public/data/timeline.bundle.json。
// data/ 是唯一真相源；bundle 是派生快照（线上接口与静态兜底都读它）。
//   node scripts/build-bundle.mjs           写入 bundle
//   node scripts/build-bundle.mjs --check   只检查 bundle 是否与 data/ 一致（CI 用）
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

/** 与 functions/_shared/validate.ts 的 compareEvents 保持一致 */
export function compareEvents(a, b) {
  const ka = String(a.sortKey || a.date);
  const kb = String(b.sortKey || b.date);
  if (ka !== kb) return ka < kb ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** 与 functions/_shared/validate.ts 的 compareGallery 保持一致 */
export function compareGallery(a, b) {
  if (a.sortKey !== b.sortKey) return a.sortKey < b.sortKey ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function readJsonDir(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
}

export function composeTimelineBundle(baseDir = rootDir) {
  const dataDir = path.join(baseDir, "data");
  const metaDoc = JSON.parse(fs.readFileSync(path.join(dataDir, "meta.json"), "utf8"));
  const branches = JSON.parse(fs.readFileSync(path.join(dataDir, "branches.json"), "utf8"));

  const events = readJsonDir(path.join(dataDir, "events")).sort(compareEvents);
  const gallery = readJsonDir(path.join(dataDir, "gallery")).sort(compareGallery);

  const bundle = {
    version: metaDoc.version || 2,
    meta: metaDoc.meta || {},
    branches,
    eras: metaDoc.eras || [],
    events,
    gallery,
  };
  const outPath = path.join(baseDir, "public", "data", "timeline.bundle.json");
  return { bundle, outPath, text: JSON.stringify(bundle, null, 2) + "\n" };
}

export function buildTimelineBundle(baseDir = rootDir) {
  const { bundle, outPath, text } = composeTimelineBundle(baseDir);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const changed = !fs.existsSync(outPath) || fs.readFileSync(outPath, "utf8") !== text;
  if (changed) fs.writeFileSync(outPath, text, "utf8");
  return { bundle, outPath, changed };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) {
    const { outPath, text } = composeTimelineBundle();
    const current = fs.existsSync(outPath) ? fs.readFileSync(outPath, "utf8") : "";
    if (current !== text) {
      console.error(`${path.relative(rootDir, outPath)} 与 data/ 不一致，请运行 npm run build:bundle。`);
      process.exit(1);
    }
    console.log("bundle 与 data/ 一致。");
  } else {
    const { bundle, outPath, changed } = buildTimelineBundle();
    console.log(
      `${changed ? "已构建" : "无变化"} ${path.relative(rootDir, outPath)}（${bundle.branches.length} 条分支 · ${bundle.events.length} 枚节点）`,
    );
  }
}
