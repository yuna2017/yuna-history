# YUNA 分支时间线（`yuna-history`）

燕山大学大学生网络信息协会（YUNA）的可扩展分支时间线，长期维护，托管在 Cloudflare Pages。

- **前端呈现**：以协会主线 `main` 为第 0 轨，东区 102（`east/102`）、西区 503（`west/503`）及未来任意第 N 条支线从主线分叉、联动并汇合，所有轨道与年份范围均由数据动态驱动。
- **线上编辑 + 安全码鉴权**：无需 OIDC，按安全码识别身份与权限（`admin` 直写主线与审核投稿，`contributor` 的修改自动生成 GitHub PR 待审核）。
- **GitHub 存档（无数据库）**：GitHub 仓库是唯一存档，`data/` 下一事件一文件。上传的老照片由前端压成 WebP，与事件 JSON、重建后的 bundle 在**同一次提交**里写入主线。

## 数据流

```text
data/meta.json + data/branches.json + data/events/*.json     ← 唯一真相源
            │  scripts/build-bundle.mjs（确定性合并，排序规则与 Functions 一致）
            ▼
public/data/timeline.bundle.json                             ← 派生快照
            │
            ├─ /api/timeline：Functions 从 GitHub 主线实时读取（边缘缓存 TIMELINE_CACHE_TTL 秒）
            └─ 静态兜底：GitHub 不可用时读取随部署发布的同一文件
```

三条写入路径都保证 `data/` 与 bundle 同步：

| 写入方式 | 如何保持一致 |
|---|---|
| 管理员在站点上编辑 | 事件文件、照片、bundle 在同一个提交里写入主线；并发冲突（ref 非快进）自动重试 3 次 |
| 管理员审核通过投稿 | 站点在主线上构造以 `[主线 HEAD, PR HEAD]` 为父提交的合并提交，事件、照片、bundle 一次落地，GitHub 自动把 PR 标记为 merged |
| 有人直接在 GitHub 上改 `data/` | `.github/workflows/sync-bundle.yml` 自动重建 bundle 并提交 |

不再被任何节点引用的站内照片（`/api/media/...`）会在编辑或删除节点的同一提交里删除，Git 历史中仍可找回。

## 目录结构

```text
yuna-history/
├── wrangler.toml                 Cloudflare Pages 配置与公开变量；可选 KV 绑定（登录限流）
├── .dev.vars.example             本地 secrets 示例（ACCESS_CODES / SESSION_SECRET / GITHUB_TOKEN）
├── .github/workflows/
│   ├── ci.yml                    数据校验、Functions 类型检查、回归测试
│   └── sync-bundle.yml           data/ 变化时重建 bundle
├── data/                         唯一真相源
│   ├── meta.json                 协会元信息、统计指标、时期 eras[]
│   ├── branches.json             可扩展分支轨道定义 branches[]
│   └── events/<id>.json          一事件一文件
├── public/                       Cloudflare Pages 静态输出目录
│   ├── index.html
│   ├── data/timeline.bundle.json 派生快照（不要手工编辑）
│   ├── assets/photos/<年>/       照片，文件名为 <事件 id>-<内容哈希>.<ext>
│   ├── styles/                   tokens.css + app.css，承接 yuna.team-new 设计规范
│   └── src/                      graph-engine.js + editor.js + app.js
├── functions/                    Cloudflare Pages Functions
│   ├── _shared/                  auth.ts、github.ts（Git Data API）、validate.ts、http.ts、cache.ts
│   └── api/                      auth/*、timeline、events/*、branches、meta、prs/*、history、media/*
└── scripts/
    ├── build-bundle.mjs          合并 data/ 生成 bundle（--check 只检查不写入）
    ├── validate-data.mjs         校验拆片文件名、分支引用与拓扑完整性
    ├── dev-server.mjs            本地全栈预览：直接运行 functions/ 的线上代码
    ├── lib/                      functions-runtime.mjs（在 Node 中运行 Functions）、mock-github.mjs（本地模拟仓库）
    └── test/                     node:test 回归测试
```

## 本地开发

需要 Node 22 及以上。

```bash
npm install
npm run dev        # 本地全栈预览（默认 http://127.0.0.1:4173，支持 HOST / PORT 环境变量）
npm run check      # 重建 bundle + 数据校验 + Functions 类型检查 + 回归测试
npm test           # 只跑回归测试
npm run dev:cf     # 在真实 workerd 运行时里调试（wrangler pages dev，需要真实 GitHub 配置）
```

`npm run dev` 运行的是 `functions/` 里的同一份接口代码，不是另一套实现：

- `.dev.vars` 未填写 `GITHUB_TOKEN` 时，GitHub 接口由本地模拟仓库提供。管理员在主线上的每次提交会写回工作区的 `data/`、`public/data/`、`public/assets/photos/`；投稿分支与 PR 队列保存在 `.local-archive/mock-github.json`。
- 填写了 `GITHUB_TOKEN` 时直连 `GITHUB_REPO`，建议只对测试仓库这么做。
- 未配置 `ACCESS_CODES` 时使用演示管理员安全码 `yuna-admin-demo`。投稿码需要用管理员登录后在「投稿码」面板签发；本地签发的投稿码保存在 `.local-archive/auth-kv.json`，重启后仍有效。

模拟仓库复刻了几条影响正确性的线上行为（非快进推送返回 422、删除不存在的路径返回 422、Contents API 对超过 1MB 的文件不返回 content），回归测试也基于它。

## 部署到 Cloudflare Pages

1. 把存档仓库（`wrangler.toml` 的 `GITHUB_REPO`，默认 `yuna2017/yuna-history`）连接到 Cloudflare Pages：
   - 构建命令：`node scripts/build-bundle.mjs`
   - 输出目录：`public`

   每次主线提交都会触发重新部署，新照片随部署进入静态资源；部署完成前由 `/api/media/` 从 GitHub 读取并写入边缘缓存。
2. 在 GitHub 为该仓库创建 **Fine-Grained Personal Access Token**，仅授予该单仓库的：
   - `Contents: Read and write`
   - `Pull requests: Read and write`
3. 在仓库 Settings → Actions → General 中允许 workflow 写入（`sync-bundle.yml` 需要 `contents: write`）。主线开了分支保护时，需要允许 GitHub Actions 与上面的 PAT 推送。
4. 写入 Secret：

```bash
npx wrangler pages secret put ACCESS_CODES --project-name yuna-history
npx wrangler pages secret put SESSION_SECRET --project-name yuna-history
npx wrangler pages secret put GITHUB_TOKEN --project-name yuna-history
```

5. KV 命名空间已在 `wrangler.toml` 里绑定为 `AUTH_KV`（换用别的命名空间时改那里的 `id`）。它保存管理员签发的投稿码和登录失败计数；不绑定时只能用管理员码登录，无法签发投稿码。也可以再在 Cloudflare 控制台为 `/api/auth/login` 加一条 WAF 速率限制规则。

### 安全码

- **管理员安全码**写在 `ACCESS_CODES`（Pages Secret）里，只放管理员码。建议每位管理员一个，便于单独更换。
- **投稿码**不写配置：管理员登录后点「投稿码」，填写用途备注、默认署名与有效期（7 / 30 / 90 / 180 / 365 天或长期）后签发。投稿码形如 `YUNA-XXXX-XXXX-XXXX-XXXX-XXXX`，**只显示一次**，KV 里只存它的 SHA-256 摘要。撤销后用它登录的人立即退出。

`ACCESS_CODES` 示例（JSON 数组）：

```json
[
  {
    "code": "替换为强随机管理员安全码",
    "name": "协会管理员",
    "allowCustomName": true,
    "label": "管理员安全码"
  }
]
```

旧配置里显式写了 `"role": "contributor"` 的条目会被忽略，不会被当成管理员。

## 安全机制

- **安全码比对**：经 SHA-256 摘要后与所有条目逐一做常量时间比对。
- **会话**：Cookie 为 HMAC-SHA256 签名（`HttpOnly; SameSite=Lax; Secure`），有效期 7 天（投稿码会话不超过投稿码本身的有效期）。每次请求都回查安全码是否仍有效：管理员码按 HMAC 指纹比对 `ACCESS_CODES`，投稿码按 id 查 `AUTH_KV`。**删除管理员码、撤销或到期的投稿码，用它登录的会话立即失效**（KV 跨机房同步最多约 60 秒）。轮换 `SESSION_SECRET` 会让所有会话失效。
- **登录限流**：同一 IP 10 分钟内错误 8 次、或全站 10 分钟内错误 60 次后暂停登录。IP 只取 Cloudflare 写入的 `CF-Connecting-IP`。绑定 `AUTH_KV` 时跨实例生效（KV 最终一致，计数可能有数秒延迟）；未绑定时只在单个 Functions 实例内存里计数，只能挡住低速尝试。
- **写接口防护**：校验 `Origin` / `Referer`（都缺失时拒绝），只接受 `application/json` 请求体，事件接口请求体上限约 4.5MB（足够 6 张 520KB 照片）。
- **输入清洗**：事件、分支、元信息在服务端按白名单清洗；链接只允许站内路径与 http(s)，照片地址只允许站内路径与 https；上传图片按文件头校验真实格式（WebP / JPEG / PNG），单张 ≤ 520KB，单次 ≤ 6 张，每个节点 ≤ 12 张。
- **投稿审核**：只合并本仓库 `submit/` 分支上由站点生成的 PR；PR 里出现事件文件和照片以外的文件、删除或重命名文件时拒绝合并，需在 GitHub 上人工处理。合并前事件文件会按在线编辑的同一规则重新清洗。

## 已知限制

- 边缘缓存按机房隔离：写入后只能清除当前机房的 `/api/timeline` 缓存，其他地区最多延迟 `TIMELINE_CACHE_TTL`（默认 60 秒）。写接口会把最新 bundle 返回给操作者，操作者本人立即可见。
- 投稿「编辑」PR 保存的是整个节点的快照。若管理员在审核前改过同一节点，合并时以投稿内容为准。
