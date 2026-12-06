import { createHash } from "node:crypto";
import { createReadStream, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const script = fileURLToPath(import.meta.url);
const readVersion = () => JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
const version = readVersion();
const tag = `v${version}`;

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

function outputLocation(channel, outputVersion = version) {
  const directory = path.join(root, "artifacts", channel);
  const suffix = channel === "preview" ? "-preview" : "";
  const file = path.join(directory, `NodesDevil-${outputVersion}${suffix}-windows-${process.arch}.exe`);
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
  run("cargo", ["build", "--locked", "--release", "--manifest-path", "src-tauri/Cargo.toml"], {
    env: { ...process.env, CARGO_TARGET_DIR: targetDir, TAURI_CONFIG: JSON.stringify(tauriConfig) },
  });
  if (commit !== commitAtHead() || (!dirty && isDirty())) throw new Error("Source changed during the build. Build the package again.");

  mkdirSync(output.directory, { recursive: true });
  cpSync(path.join(targetDir, "release", "nodesdevil.exe"), output.file);
  const sha256 = await checksum(output.file);
  writeFileSync(output.manifest, `${JSON.stringify({ channel, version, tag, commit, dirty, sha256 }, null, 2)}\n`);
  console.log(output.file);
  if (channel === "release" && dirty) console.log("Local candidate built with uncommitted changes. A GitHub release requires a clean version commit.");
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

async function publish() {
  const output = outputLocation("release");
  const manifest = JSON.parse(readFileSync(output.manifest, "utf8"));
  const commit = commitAtHead();
  if (manifest.channel !== "release" || manifest.version !== version || manifest.tag !== tag || manifest.commit !== commit || manifest.dirty || isDirty()) {
    throw new Error("Build the release from the current clean version commit before publishing.");
  }
  const expected = await checksum(output.file);
  if (manifest.sha256 !== expected) throw new Error("The local executable changed after it was built.");
  const repo = githubRepository();
  let release = readRelease(repo);
  const localTag = git(["rev-parse", "--verify", `refs/tags/${tag}^{commit}`], true).stdout;
  if (localTag && localTag !== commit) throw new Error(`${tag} already points to another local commit.`);
  if (!remoteTagCommit()) {
    run("git", ["push", "origin", `${localTag ? `refs/tags/${tag}` : commit}:refs/tags/${tag}`]);
  }
  if (remoteTagCommit() !== commit) throw new Error(`${tag} points to a different commit on GitHub.`);
  if (!release) {
    run("gh", ["release", "create", tag, "--repo", repo, "--draft", "--verify-tag", "--generate-notes"]);
    release = readRelease(repo);
  }
  if (release?.tagName !== tag) throw new Error(`Could not confirm the release for ${tag}.`);
  const name = path.basename(output.file);
  let asset = release.assets.find(item => item.name === name);
  if (!asset && release.isDraft) {
    run("gh", ["release", "upload", tag, output.file, "--repo", repo]);
    release = readRelease(repo);
    asset = release?.assets.find(item => item.name === name);
  }
  if (!asset) throw new Error(`No uploaded asset found for ${name}.`);
  await verifyAsset(repo, asset, expected);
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
  run(process.execPath, [script, "release"]);
  run(process.execPath, [path.join(root, "test/desktop-smoke.mjs"), outputLocation("release", readVersion()).file]);
  run(process.execPath, [script, "publish"]);
}

try {
  if (process.platform !== "win32") throw new Error("The current packaging commands target Windows.");
  const [action, increment] = process.argv.slice(2);
  if (action === "preview" || action === "release") await build(action);
  else if (action === "run") {
    await build("preview");
    run(outputLocation("preview").file, []);
  }
  else if (action === "bump") bump(increment);
  else if (action === "publish") await publish();
  else throw new Error("Choose preview, release, run, bump or publish.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
