// 本地开发与测试用的 KV（Cloudflare KVNamespace 的子集：get / put / delete / list）。
// 支持 expirationTtl 与 metadata；可序列化，供本地开发服务器跨重启保存签发的投稿码。

export class MemoryKV {
  constructor(entries = []) {
    /** @type {Map<string, { value: string, metadata?: unknown, expiresAt?: number }>} */
    this.store = new Map(entries);
    /** 内容变化时回调（本地开发服务器用来落盘） */
    this.onChange = null;
  }

  #live(key) {
    const rec = this.store.get(key);
    if (!rec) return null;
    if (rec.expiresAt && rec.expiresAt <= Date.now()) {
      this.store.delete(key);
      return null;
    }
    return rec;
  }

  async get(key, type) {
    const rec = this.#live(key);
    if (!rec) return null;
    const t = typeof type === "string" ? type : type?.type;
    return t === "json" ? JSON.parse(rec.value) : rec.value;
  }

  async put(key, value, opts = {}) {
    const rec = { value: String(value) };
    if (opts.metadata !== undefined) rec.metadata = JSON.parse(JSON.stringify(opts.metadata));
    if (opts.expirationTtl) rec.expiresAt = Date.now() + Number(opts.expirationTtl) * 1000;
    if (opts.expiration) rec.expiresAt = Number(opts.expiration) * 1000;
    this.store.set(key, rec);
    this.onChange?.();
  }

  async delete(key) {
    this.store.delete(key);
    this.onChange?.();
  }

  async list({ prefix = "", limit = 1000, cursor } = {}) {
    const names = [...this.store.keys()].filter((k) => k.startsWith(prefix) && this.#live(k)).sort();
    const start = cursor ? Number(cursor) : 0;
    const page = names.slice(start, start + limit);
    const done = start + limit >= names.length;
    return {
      keys: page.map((name) => {
        const rec = this.store.get(name);
        return {
          name,
          ...(rec.metadata !== undefined ? { metadata: rec.metadata } : {}),
          ...(rec.expiresAt ? { expiration: Math.floor(rec.expiresAt / 1000) } : {}),
        };
      }),
      list_complete: done,
      cursor: done ? "" : String(start + limit),
    };
  }

  toJSON() {
    return [...this.store.entries()];
  }
}
