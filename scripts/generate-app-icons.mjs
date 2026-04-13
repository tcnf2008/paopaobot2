import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");
const desktopRoot = path.join(repoRoot, "apps/desktop");
const sourceSvgPath = path.join(desktopRoot, "public/icon.svg");
const publicDir = path.join(desktopRoot, "public");
const buildDir = path.join(desktopRoot, "build");
const iconsetDir = path.join(buildDir, "icon.iconset");
const iconPngPath = path.join(publicDir, "icon.png");
const buildIconPngPath = path.join(buildDir, "icon.png");
const iconIcoPath = path.join(buildDir, "icon.ico");
const iconIcnsPath = path.join(buildDir, "icon.icns");
const tempPng1024Path = path.join(os.tmpdir(), `paopaobot-icon-${process.pid}.png`);

const iconsetSizes = [
  { size: 16, name: "icon_16x16.png" },
  { size: 32, name: "icon_16x16@2x.png" },
  { size: 32, name: "icon_32x32.png" },
  { size: 64, name: "icon_32x32@2x.png" },
  { size: 128, name: "icon_128x128.png" },
  { size: 256, name: "icon_128x128@2x.png" },
  { size: 256, name: "icon_256x256.png" },
  { size: 512, name: "icon_256x256@2x.png" },
  { size: 512, name: "icon_512x512.png" },
  { size: 1024, name: "icon_512x512@2x.png" }
];

function run(command, args) {
  execFileSync(command, args, {
    cwd: repoRoot,
    stdio: "inherit"
  });
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function removeIfExists(targetPath) {
  if (fs.existsSync(targetPath)) {
    fs.rmSync(targetPath, { recursive: true, force: true });
  }
}

if (!fs.existsSync(sourceSvgPath)) {
  throw new Error(`Source icon is missing: ${sourceSvgPath}`);
}

ensureDir(publicDir);
ensureDir(buildDir);
removeIfExists(iconsetDir);
ensureDir(iconsetDir);

run("sips", ["-s", "format", "png", sourceSvgPath, "--out", tempPng1024Path]);
fs.copyFileSync(tempPng1024Path, iconPngPath);
fs.copyFileSync(tempPng1024Path, buildIconPngPath);

for (const { size, name } of iconsetSizes) {
  run("sips", ["-z", String(size), String(size), tempPng1024Path, "--out", path.join(iconsetDir, name)]);
}

run("iconutil", ["-c", "icns", iconsetDir, "-o", iconIcnsPath]);

run("python3", [
  "-c",
  [
    "from PIL import Image",
    `img = Image.open(${JSON.stringify(tempPng1024Path)})`,
    `img.save(${JSON.stringify(iconIcoPath)}, sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])`
  ].join("; ")
]);

fs.rmSync(tempPng1024Path, { force: true });
fs.rmSync(iconsetDir, { recursive: true, force: true });

console.log(`Generated desktop icons from ${path.relative(repoRoot, sourceSvgPath)}`);
console.log(`- ${path.relative(repoRoot, iconPngPath)}`);
console.log(`- ${path.relative(repoRoot, buildIconPngPath)}`);
console.log(`- ${path.relative(repoRoot, iconIcnsPath)}`);
console.log(`- ${path.relative(repoRoot, iconIcoPath)}`);
