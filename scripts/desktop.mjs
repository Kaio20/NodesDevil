import { createHash } from "node:crypto";
import { createReadStream, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
const tag = `v${version}`;
const macTarget = "universal-apple-darwin";
const macPackage = "macos-universal.dmg";
const isMac = process.platform === "darwin";
const windowsPackage = `windows-${isMac ? "x64" : process.arch}.exe`;
const hostPackage = isMac ? macPackage : windowsPackage;

function run(command, args, { capture = false, env = process.env, allowFailure = false } = {}) {
  const result = spawnSync(command, args, {
    cwd: root, env, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFailure) {
    throw new Error(result.stderr?.trim() || `${command} failed with status ${result.status}`);
  }
  return { ok: result.status === 0, stdout: result.stdout?.trim() ?? "", stderr: result.stderr?.trim() ?? "" };
}

const git = (args, allowFailure = false) => run("git", args, { capture: true, allowFailure });
const commitAtHead = () => git(["rev-parse", "HEAD"]).stdout;
const isDirty = () => git(["status", "--porcelain", "--untracked-files=normal"]).stdout.length > 0;

function checksum(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(file);
    stream.on("data", chunk => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function outputLocation(channel, platform = hostPackage) {
  const directory = path.join(root, "artifacts", channel);
  const suffix = channel === "preview" ? "-preview" : "";
  const file = path.join(directory, `NodesDevil-${version}${suffix}-${platform}`);
  return { directory, file, manifest: `${file}.json` };
}

async function build(channel) {
  const commit = commitAtHead();
  const dirty = isDirty();
  const output = outputLocation(channel);
  const ui = path.join(root, "dist-desktop");
  run(process.execPath, [path.join(root, "node_modules/vite/bin/vite.js"), "build", "--mode", "desktop", "--outDir", ui, "--emptyOutDir"]);
  const publicDir = path.join(root, "public");
  cpSync(publicDir, ui, { recursive: true, filter: source => source !== path.join(publicDir, "test-assets") });

  const preview = channel === "preview";
  const config = JSON.parse(readFileSync(path.join(root, "src-tauri/tauri.conf.json"), "utf8"));
  const tauriConfig = preview ? {
    productName: "NodesDevil Preview",
    identifier: "com.kaio20.nodesdevil.preview",
    app: { windows: config.app.windows.map(window => ({ ...window, title: "NodesDevil Preview" })) },
  } : {};
  const targetDir = path.join(root, "src-tauri", "target");
  const env = { ...process.env, CARGO_TARGET_DIR: targetDir };
  let bundle = path.join(targetDir, "release", "nodesdevil.exe");
  let launch = output.file;
  if (isMac) {
    const product = tauriConfig.productName ?? config.productName;
    const bundleDir = path.join(targetDir, macTarget, "release", "bundle");
    bundle = path.join(bundleDir, "dmg", `${product}_${version}_universal.dmg`);
    launch = path.join(bundleDir, "macos", `${product}.app`);
    run(process.execPath, [
      path.join(root, "node_modules/@tauri-apps/cli/tauri.js"), "build", "--ci",
      "--target", macTarget, "--bundles", "app,dmg", "--config", JSON.stringify(tauriConfig), "--", "--locked",
    ], { env });
  } else {
    run("cargo", ["build", "--locked", "--release", "--manifest-path", "src-tauri/Cargo.toml"], {
      env: { ...env, TAURI_CONFIG: JSON.stringify(tauriConfig) },
    });
  }
  if (commit !== commitAtHead() || (!dirty && isDirty())) throw new Error("Source changed during the build. Build the package again.");

  mkdirSync(output.directory, { recursive: true });
  cpSync(bundle, output.file);
  const sha256 = await checksum(output.file);
  writeFileSync(output.manifest, `${JSON.stringify({ channel, version, tag, commit, dirty, sha256 }, null, 2)}\n`);
  console.log(output.file);
  if (channel === "release" && dirty) console.log("Local candidate built with uncommitted changes. A GitHub release requires a clean version commit.");
  return launch;
}

function githubRepository() {
  const url = git(["remote", "get-url", "origin"]).stdout;
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(url);
  if (!match) throw new Error("The origin remote must identify a GitHub repository.");
  return match[1];
}

function readRelease(repo) {
  const result = run("gh", ["release", "view", tag, "--repo", repo, "--json", "tagName,isDraft,assets,url"], { capture: true, allowFailure: true });
  if (result.ok) return JSON.parse(result.stdout);
  if (!/release not found/i.test(result.stderr)) throw new Error(result.stderr || "Unable to read GitHub release.");
}

function remoteTagCommit() {
  const refs = git(["ls-remote", "--tags", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`]).stdout.split("\n");
  const peeled = refs.find(ref => ref.trim().endsWith(`refs/tags/${tag}^{}`));
  return (peeled ?? refs[0]).split(/\s/)[0];
}

async function verifyAsset(repo, asset, expected) {
  if (asset.digest) {
    if (asset.digest.toLowerCase() === `sha256:${expected}`) return;
    throw new Error(`The uploaded ${asset.name} has different contents.`);
  }
  const directory = mkdtempSync(path.join(tmpdir(), "nodesdevil-release-"));
  const file = path.join(directory, asset.name);
  try {
    run("gh", ["release", "download", tag, "--repo", repo, "--pattern", asset.name, "--dir", directory]);
    if (await checksum(file) !== expected) throw new Error(`The uploaded ${asset.name} has different contents.`);
  } finally {
    if (existsSync(file)) unlinkSync(file);
    rmdirSync(directory);
  }
}

async function verifyBuild(output, commit) {
  if (!existsSync(output.file) || !existsSync(output.manifest)) {
    throw new Error(`Missing ${path.basename(output.file)} or its JSON manifest. Build it on its platform and place both files in artifacts/release.`);
  }
  const manifest = JSON.parse(readFileSync(output.manifest, "utf8"));
  if (manifest.channel !== "release" || manifest.version !== version || manifest.tag !== tag || manifest.commit !== commit || manifest.dirty !== false) {
    throw new Error(`Rebuild ${path.basename(output.file)} from the current clean version commit before publishing.`);
  }
  const expected = await checksum(output.file);
  if (manifest.sha256 !== expected) throw new Error(`${output.file} changed after it was built.`);
  return expected;
}

async function publish() {
  const commit = commitAtHead();
  if (isDirty()) throw new Error("Publish from the current clean version commit.");
  const assets = await Promise.all([windowsPackage, macPackage].map(async platform => {
    const output = outputLocation("release", platform);
    return { file: output.file, hash: await verifyBuild(output, commit) };
  }));
  if (commit !== commitAtHead() || isDirty()) throw new Error("Source changed during release verification.");
  const repo = githubRepository();
  let release = readRelease(repo);
  const localTag = git(["rev-parse", "--verify", `refs/tags/${tag}^{commit}`], true).stdout;
  if (localTag && localTag !== commit) throw new Error(`${tag} already points to another local commit.`);
  if (!remoteTagCommit()) {
    run("git", ["push", "origin", `${localTag ? `refs/tags/${tag}` : commit}:refs/tags/${tag}`]);
  }
  if (remoteTagCommit() !== commit) throw new Error(`${tag} points to a different commit on GitHub.`);
  if (!release) {
    run("gh", [
      "release", "create", tag, "--repo", repo, "--draft", "--verify-tag", "--generate-notes",
      "--title", `NodesDevil ${tag}`,
      "--notes", "Desktop builds for Windows (WebView2) and macOS (Intel and Apple Silicon). The macOS app is ad-hoc signed and has no Apple notarization.",
    ]);
    release = readRelease(repo);
  }
  if (release?.tagName !== tag) throw new Error(`Could not confirm the release for ${tag}.`);
  for (const { file, hash } of assets) {
    const name = path.basename(file);
    let asset = release.assets.find(item => item.name === name);
    if (!asset && release.isDraft) {
      run("gh", ["release", "upload", tag, file, "--repo", repo]);
      release = readRelease(repo);
      asset = release?.assets.find(item => item.name === name);
    }
    if (!asset) throw new Error(`No uploaded asset found for ${name}.`);
    await verifyAsset(repo, asset, hash);
  }
  if (release.isDraft) run("gh", ["release", "edit", tag, "--repo", repo, "--draft=false", "--verify-tag"]);
  const published = readRelease(repo);
  if (!published || published.isDraft || published.tagName !== tag) throw new Error("Release publication could not be verified.");
  console.log(published.url);
}

function bump(increment) {
  if (!/^(patch|minor|major|\d+\.\d+\.\d+)$/.test(increment ?? "")) throw new Error("Choose patch, minor, major or an exact stable version.");
  if (isDirty()) throw new Error("Start the release bump from a clean working tree.");
  if (!process.env.npm_execpath) throw new Error("Run this command with npm run release:bump.");
  run(process.execPath, [process.env.npm_execpath, "version", increment, "--git-tag-version=true", "--tag-version-prefix=v"]);
}

try {
  if (process.platform !== "win32" && !isMac) throw new Error("Build on Windows or macOS.");
  const [action, ...args] = process.argv.slice(2);
  if (action === "preview" || action === "release") await build(action);
  else if (action === "run") {
    const launch = await build("preview");
    if (isMac) run("open", [launch]);
    else run(launch, []);
  } else if (action === "test") {
    if (isMac) run("bash", [path.join(root, "test/desktop-macos-smoke.sh"), args[0] ?? outputLocation("release").file]);
    else run(process.execPath, [path.join(root, "test/desktop-smoke.mjs"), ...args]);
  } else if (action === "bump") bump(args[0]);
  else if (action === "publish") await publish();
  else throw new Error("Choose preview, release, run, test, bump or publish.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
