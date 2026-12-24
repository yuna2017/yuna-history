// 前端静态自检：public/src 下的脚本没有引用未定义的名字、导入都能解析、HTML 里的 data-* 钩子都存在。
// 用 TypeScript 的 checkJs 只取“找不到名字/导出”这几类错误，不做类型约束，误删函数时会在这里报出来。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";
import { rootDir } from "./helpers.mjs";

const srcDir = path.join(rootDir, "public", "src");
const files = fs.readdirSync(srcDir).filter((f) => f.endsWith(".js")).map((f) => path.join(srcDir, f));

// 2304 找不到名字 · 2552 找不到名字（有拼写建议）· 2305/2724 模块没有该导出 · 2307 找不到模块
const NAME_ERRORS = new Set([2304, 2552, 2305, 2724, 2307]);

describe("前端脚本", () => {
  it("没有引用未定义的函数或变量，导入均可解析", () => {
    const program = ts.createProgram(files, {
      allowJs: true,
      checkJs: true,
      noEmit: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
      types: [],
    });
    const problems = ts
      .getPreEmitDiagnostics(program)
      .filter((d) => NAME_ERRORS.has(d.code) && d.file)
      .map((d) => {
        const { line } = d.file.getLineAndCharacterOfPosition(d.start);
        return `${path.relative(rootDir, d.file.fileName)}:${line + 1} ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`;
      });
    assert.deepEqual(problems, []);
  });

  it("脚本里查询的 data-* 钩子在 index.html 中都存在", () => {
    const html = fs.readFileSync(path.join(rootDir, "public", "index.html"), "utf8");
    const missing = [];
    for (const file of files) {
      const src = fs.readFileSync(file, "utf8");
      // 只检查固定在 HTML 里的元素：document.querySelector("[data-xxx]")
      for (const m of src.matchAll(/document\.querySelector\("\[(data-[a-z-]+)\]"\)/g)) {
        if (!html.includes(m[1])) missing.push(`${path.basename(file)}: ${m[1]}`);
      }
    }
    assert.deepEqual(missing, []);
  });
});
