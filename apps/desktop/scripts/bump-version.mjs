#!/usr/bin/env node
/**
 * 打包前自动递增 apps/desktop/package.json 的 patch 版本号。
 *
 * 用法：
 *   node scripts/bump-version.mjs            # 直接把 patch +1 并写回
 *   node scripts/bump-version.mjs --dry-run  # 只打印结果，不写文件
 *
 * 跳过：
 *   PAOPAO_SKIP_VERSION_BUMP=1 node scripts/bump-version.mjs
 *
 * 设计约束：
 * - 版本号唯一来源就是本包的 package.json，所以这里只改这一处。
 * - 只做定向字符串替换，不重新序列化 JSON，避免把整个文件格式重排。
 * - 语义化版本只递增 patch 段（0.9.9 -> 0.9.10），保证 Windows NSIS 的
 *   VIProductVersion 仍然满足纯数字 X.X.X.X 约束。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const packageJsonPath = path.resolve(scriptDir, "..", "package.json");
const dryRun = process.argv.includes("--dry-run");

if (process.env.PAOPAO_SKIP_VERSION_BUMP === "1") {
  console.log("[paopao] PAOPAO_SKIP_VERSION_BUMP=1，跳过版本号自增。");
  process.exit(0);
}

const raw = fs.readFileSync(packageJsonPath, "utf8");
const versionPattern = /("version"\s*:\s*")(\d+)\.(\d+)\.(\d+)(")/;
const matched = versionPattern.exec(raw);

if (!matched) {
  console.error(
    `[paopao] 无法在 ${packageJsonPath} 中找到形如 "version": "X.Y.Z" 的字段，版本号自增已中止。`
  );
  process.exit(1);
}

const [, prefix, major, minor, patch, suffix] = matched;
const nextVersion = `${major}.${minor}.${Number(patch) + 1}`;
const nextRaw = raw.replace(versionPattern, `${prefix}${nextVersion}${suffix}`);

console.log(`[paopao] 版本号自增：${major}.${minor}.${patch} -> ${nextVersion}`);

if (dryRun) {
  console.log("[paopao] --dry-run 模式，未写入文件。");
  process.exit(0);
}

fs.writeFileSync(packageJsonPath, nextRaw, "utf8");
console.log(`[paopao] 已写回 ${packageJsonPath}`);
