#!/usr/bin/env node
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const clientDir = fileURLToPath(new URL(".", import.meta.url));
const defaultOutDir = join(clientDir, "src-tauri", "resources", "windows");

// Pinned official Git for Windows MinGit (MSYS2 GNU Bash + coreutils) releases.
export const MINGIT_RELEASE = {
  version: "2.56.1.2",
  tag: "v2.56.1.windows.2",
  sourceUrl: "https://github.com/git-for-windows/git/releases/tag/v2.56.1.windows.2",
  assets: {
    x64: {
      filename: "MinGit-2.56.1.2-64-bit.zip",
      sha256: "e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28",
    },
    arm64: {
      filename: "MinGit-2.56.1.2-arm64.zip",
      sha256: "84ae1d8b39131a6ad363004a3681cc9fa7490ce8eb82bc4f956fa047a2701caf",
    },
  },
};

function log(message) {
  console.log(`[prepare-mingit] ${message}`);
}

function parseArgs(argv) {
  let arch = process.arch === "arm64" ? "arm64" : "x64";
  let outDir = defaultOutDir;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--arch") {
      arch = (argv[++i] ?? "").trim().toLowerCase();
    } else if (arg === "--out-dir") {
      outDir = resolve(argv[++i] ?? "");
    } else if (arg === "-h" || arg === "--help") {
      console.log("Usage: node client/prepare-mingit.mjs [--arch x64|arm64] [--out-dir <dir>]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!Object.hasOwn(MINGIT_RELEASE.assets, arch)) {
    throw new Error(`Unsupported Windows architecture "${arch}" (expected x64 or arm64).`);
  }
  return { arch, outDir };
}

async function sha256File(filePath) {
  const hash = createHash("sha256");
  await new Promise((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", rejectPromise);
    stream.on("end", resolvePromise);
  });
  return hash.digest("hex");
}

async function downloadFile(url, destination) {
  const response = await fetch(url, {
    headers: { "User-Agent": "clinavat-client-builder" },
    redirect: "follow",
  });
  if (!response.ok || !response.body) {
    throw new Error(`Download failed (${response.status} ${response.statusText}): ${url}`);
  }
  const tempPath = `${destination}.tmp.${process.pid}`;
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(tempPath));
    renameSync(tempPath, destination);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}

function buildNoticesText(asset) {
  return [
    "Third-Party Open Source Notices (Windows Bundled Git Bash Runtime)",
    "==================================================================",
    "",
    "This Windows distribution of Clinavat bundles an unmodified official archive of",
    `Git for Windows MinGit (${MINGIT_RELEASE.version}, ${asset.filename}) as an optional`,
    "fallback POSIX shell environment when Git for Windows is not already installed.",
    "",
    "Clinavat invokes the bundled shell strictly as an external subprocess.",
    "",
    "Components included in the bundled archive are licensed under their respective",
    "open-source licenses (including GNU GPLv2 for Git, GNU GPLv3 for GNU Bash and",
    "GNU Coreutils, and MSYS2/Cygwin/OpenSSL/curl/zlib licenses). The complete license",
    "texts are included inside the archive (LICENSE.txt and ucrt64/share/licenses/).",
    "",
    `Upstream Release & Source Code: ${MINGIT_RELEASE.sourceUrl}`,
    "Git for Windows Project: https://gitforwindows.org/",
    `Archive SHA-256: ${asset.sha256}`,
    "",
  ].join("\n");
}

async function main() {
  const { arch, outDir } = parseArgs(process.argv.slice(2));
  const asset = MINGIT_RELEASE.assets[arch];
  const downloadUrl = `https://github.com/git-for-windows/git/releases/download/${MINGIT_RELEASE.tag}/${asset.filename}`;

  mkdirSync(outDir, { recursive: true });
  const archivePath = join(outDir, "mingit.zip");
  const manifestPath = join(outDir, "mingit.json");
  const noticesPath = join(outDir, "THIRD_PARTY_NOTICES.txt");

  let needDownload = true;
  if (existsSync(archivePath)) {
    const existingSha = await sha256File(archivePath);
    if (existingSha === asset.sha256) {
      log(`Reusing verified cached archive at ${archivePath}`);
      needDownload = false;
    } else {
      log(`Cached archive digest mismatch (${existingSha}), re-downloading...`);
      rmSync(archivePath, { force: true });
    }
  }

  if (needDownload) {
    log(`Downloading ${downloadUrl}`);
    await downloadFile(downloadUrl, archivePath);
    const actualSha = await sha256File(archivePath);
    if (actualSha !== asset.sha256) {
      rmSync(archivePath, { force: true });
      throw new Error(`SHA-256 mismatch for ${asset.filename}: expected ${asset.sha256}, got ${actualSha}`);
    }
    log(`Verified SHA-256: ${actualSha}`);
  }

  const manifest = {
    version: MINGIT_RELEASE.version,
    arch,
    archive: "mingit.zip",
    sha256: asset.sha256,
    sourceUrl: MINGIT_RELEASE.sourceUrl,
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  writeFileSync(noticesPath, buildNoticesText(asset), "utf8");
  log(`Prepared bundled MinGit resources in ${outDir}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[prepare-mingit] ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
