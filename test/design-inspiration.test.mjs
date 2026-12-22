import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { REPO } from "./helpers.mjs";

const TOOLS = path.join(REPO, "skills", "design-inspiration", "tools");
const FIXTURES = path.join(REPO, "test", "fixtures", "design-inspiration");
const GOOD = path.join(FIXTURES, "good.png");
const CLIP = path.join(FIXTURES, "clip.mp4"); // 2 s at 50 fps; frame n shows a white bar n px wide
const PAGE = pathToFileURL(path.join(FIXTURES, "page.html")).href;
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const notMac = process.platform !== "darwin" && "the design-inspiration tools are macOS only";
const noChrome = notMac || (!fs.existsSync(CHROME) && `Chrome not found at ${CHROME}`);
const noSwift = notMac || (spawnSync("swiftc", ["--version"]).status !== 0 && "swiftc not available");

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sn-design-")));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const scratch = () => fs.mkdtempSync(path.join(root, "t-"));

// Async, because some tests serve the page from this process. The limit only stops a broken tool.
function start(cmd, args, env = {}) {
  const child = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], timeout: 150_000, killSignal: "SIGKILL" });
  let out = "", err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const result = once(child, "close").then(([code, signal]) => ({ code, signal, out, err, lines: err.split("\n").filter(Boolean) }));
  return { child, result };
}
const run = (...args) => start(...args).result;
const shot = (args, env) => run("bash", [path.join(TOOLS, "shot.sh"), ...args], { CHROME, SHOT_TIMEOUT: "120", ...env });

// PNG and JPEG alike: sips writes an uncompressed 24-bit BMP.
function pixels(file) {
  const bmp = path.join(scratch(), "x.bmp");
  execFileSync("sips", ["-s", "format", "bmp", file, "--out", bmp], { stdio: "ignore" });
  const b = fs.readFileSync(bmp);
  const start = b.readUInt32LE(10), width = b.readInt32LE(18), h = b.readInt32LE(22), height = Math.abs(h);
  assert.equal(b.readUInt16LE(28), 24);
  const stride = Math.ceil((width * 3) / 4) * 4;
  const at = (x, y) => {
    const o = start + (h < 0 ? y : height - 1 - y) * stride + x * 3;
    return [b[o + 2], b[o + 1], b[o]];
  };
  const area = (x, y, w, hh) => Array.from({ length: w * hh }, (_, i) => at(x + (i % w), y + Math.floor(i / w)));
  return { width, height, at, area };
}
const distance = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]));
const mean = (px) => [0, 1, 2].map((i) => px.reduce((sum, p) => sum + p[i], 0) / px.length);
const GREEN = [0, 255, 0], BLUE = [0, 0, 255], BLACK = [0, 0, 0];
const near = (a, b) => distance(a, b) < 60; // tolerates display colour profiles

// A CHROME that records its own profile, so leftovers can be told from those of any other run.
function browser(t, body = 'exec "$REAL_CHROME" "$@"') {
  const dir = scratch(), file = path.join(dir, "browser"), log = path.join(dir, "profiles");
  fs.writeFileSync(file, `#!/bin/bash\nfor a; do case $a in --user-data-dir=*) profile=\${a#*=};; esac; done\necho "$profile" >> '${log}'\nn=$(wc -l < '${log}')\n${body}\n`, { mode: 0o755 });
  const profiles = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
  const processes = () => execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 2 ** 26 }).split("\n").filter((l) => profiles().some((p) => l.includes(p)));
  t.after(() => {
    for (const l of processes()) try { process.kill(parseInt(l, 10), "SIGKILL"); } catch {}
    for (const p of profiles()) if (p.startsWith("/tmp/shot-")) fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return {
    env: { CHROME: file, REAL_CHROME: CHROME },
    profiles,
    async assertGone(runs) {
      assert.equal(profiles().length, runs, "browser starts");
      for (const wait of [0, 300]) {
        await sleep(wait);
        assert.deepEqual({ processes: processes(), profiles: profiles().filter((p) => fs.existsSync(p)) }, { processes: [], profiles: [] });
      }
    },
  };
}
// Hangs, with a helper process that outlives its parent unless it is killed too.
const HANGING = '(exec -a "helper $profile" sleep 120) &\nwait';

async function until(condition, what) {
  for (let i = 0; i < 600; i++, await sleep(100)) if (condition()) return;
  assert.fail(`timed out waiting for ${what}`);
}

async function serve(t, handler) {
  const server = http.createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}/`;
}

function assertFailures(res, url, budgets, reason = /[a-z]{3}/) {
  assert.deepEqual({ code: res.code, messages: res.lines.length }, { code: 1, messages: budgets.length }, res.err);
  budgets.forEach((b, i) => {
    assert.ok(res.lines[i].includes(url), res.lines[i]);
    const [, message] = res.lines[i].replace(url, "").split(new RegExp(`\\b${b}\\b`), 2);
    assert.match(message ?? "", reason, res.lines[i]);
  });
}

test("shot: the page sees a 430x932 viewport and the PNG holds its right edge", { skip: noChrome }, async (t) => {
  const b = browser(t), out = path.join(scratch(), "phone");
  const res = await shot([`${PAGE}#430x932`, out, "430", "932", "200"], b.env);
  assert.equal(res.code, 0, res.err);
  const png = pixels(`${out}-200.png`);
  assert.deepEqual([png.width, png.height], [430, 932]);
  const seen = { viewport: near(png.at(200, 600), GREEN), rightEdge: near(png.at(427, 120), BLUE), besideEdge: near(png.at(420, 120), GREEN) };
  assert.deepEqual(seen, { viewport: true, rightEdge: true, besideEdge: true });
  await b.assertGone(1);
});

test("shot: timers, CSS animations and element.animate all advance by each budget", { skip: noChrome }, async (t) => {
  const b = browser(t), dir = scratch();
  const res = await shot([`${PAGE}#640x400`, path.join(dir, "p"), "640", "400", "1000", "3000"], b.env);
  assert.equal(res.code, 0, res.err);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["p-1000.png", "p-3000.png"]);
  for (const budget of [1000, 3000]) {
    const png = pixels(path.join(dir, `p-${budget}.png`));
    const ms = [220, 280, 340].map((y) => 10 * png.area(0, y, 640, 1).filter((c) => near(c, BLACK)).length);
    // Wide upper bound: a busy machine loads and captures slowly.
    assert.ok(ms.every((v) => v > budget - 300 && v < budget + 1600), `timer, CSS, element.animate at ${budget} ms: ${ms}`);
  }
  await b.assertGone(2);
});

test("shot: 2, 3 and 4 arguments use the defaults for the rest", { skip: noChrome }, async () => {
  const cases = [[[], 1280, 800], [["640"], 640, 800], [["", "600"], 1280, 600]];
  const seen = await Promise.all(cases.map(async ([size, width, height]) => {
    const dir = scratch();
    const { code, err } = await shot([`${PAGE}#${width}x${height}`, path.join(dir, "p"), ...size]);
    const files = fs.readdirSync(dir), png = files.length === 1 && pixels(path.join(dir, files[0]));
    return { size, code, err, files, png: png && [png.width, png.height], viewport: png && near(png.at(200, 500), GREEN) };
  }));
  assert.deepEqual(seen, cases.map(([size, width, height]) => ({ size, code: 0, err: "", files: ["p-4000.png"], png: [width, height], viewport: true })));
});

test("shot: a page whose image arrives late is captured with it", { skip: noChrome }, async (t) => {
  const url = await serve(t, (req, res) => {
    if (req.url === "/late.png") setTimeout(() => res.setHeader("Content-Type", "image/png").end(fs.readFileSync(GOOD)), 1000);
    else res.setHeader("Content-Type", "text/html").end('<body style="margin:0"><img src="/late.png" width="300" height="300">');
  });
  const out = path.join(scratch(), "p");
  const res = await shot([url, out, "430", "932", "300"], { SHOT_TIMEOUT: "40" });
  assert.deepEqual([res.code, res.err], [0, ""]);
  assert.ok(near(mean(pixels(`${out}-300.png`).area(10, 10, 280, 280)), mean(pixels(GOOD).area(0, 0, 64, 64))));
});

test("shot: a budget that does not fit in SHOT_TIMEOUT fails without a browser, the other is written", { skip: noChrome }, async (t) => {
  const b = browser(t), dir = scratch();
  const res = await shot([PAGE, path.join(dir, "p"), "430", "932", "40000", "200"], { ...b.env, SHOT_TIMEOUT: "40" });
  assertFailures(res, PAGE, [40000], /SHOT_TIMEOUT/);
  assert.deepEqual(fs.readdirSync(dir), ["p-200.png"]);
  await b.assertGone(1);
});

test("shot: bad arguments exit 2 with the usage", { skip: notMac }, async (t) => {
  const b = browser(t, "exit 0"), dir = scratch(), p = path.join(dir, "p");
  for (const args of [[], [PAGE], [PAGE, p, "0"], [PAGE, p, "abc"], [PAGE, p, "430", "-932"], [PAGE, p, "430", "932", "1.5"], [PAGE, p, "430", "932", "100", "x"]]) {
    const res = await shot(args, b.env);
    assert.equal(res.code, 2, `${args.slice(2)}: ${res.err}`);
    assert.match(res.err, /usage/i);
  }
  assert.deepEqual([b.profiles(), fs.readdirSync(dir)], [[], []]);
});

for (const [name, body, runs, reason] of [
  ["a browser that exits 0 without a PNG", "exit 0", 2],
  ["a browser that crashes", "kill -9 $$", 2],
  ["a hanging browser", HANGING, 2, /timed out/],
  ["a missing browser", null, 0],
]) {
  test(`shot: ${name} is reported per budget and no old PNG survives`, { skip: notMac }, async (t) => {
    const b = browser(t, body ?? ""), dir = scratch();
    for (const budget of [111, 222]) fs.writeFileSync(path.join(dir, `p-${budget}.png`), "stale");
    const env = { ...b.env, SHOT_TIMEOUT: reason ? "3" : "30", ...(body === null && { CHROME: path.join(dir, "no-such-browser") }) };
    const res = await shot([PAGE, path.join(dir, "p"), "430", "932", "111", "222"], env);
    await b.assertGone(runs);
    assert.deepEqual(fs.readdirSync(dir), [], "old PNGs");
    assertFailures(res, PAGE, [111, 222], reason);
  });
}

test("shot: a failed budget does not stop the next one", { skip: noChrome }, async (t) => {
  const b = browser(t, '[ "$n" -eq 1 ] && exit 0\nexec "$REAL_CHROME" "$@"'), dir = scratch();
  const res = await shot([`${PAGE}#430x932`, path.join(dir, "p"), "430", "932", "111", "222"], b.env);
  assertFailures(res, `${PAGE}#430x932`, [111]);
  assert.deepEqual(fs.readdirSync(dir), ["p-222.png"]);
  assert.equal(pixels(path.join(dir, "p-222.png")).height, 932);
  await b.assertGone(2);
});

test("shot: a page that never answers times out and leaves nothing behind", { skip: noChrome }, async (t) => {
  let requests = 0;
  const b = browser(t), url = await serve(t, () => requests++), dir = scratch();
  const res = await shot([url, path.join(dir, "p"), "430", "932", "500"], { ...b.env, SHOT_TIMEOUT: "6" });
  assert.ok(requests, "the browser never asked for the page");
  await b.assertGone(1);
  assert.deepEqual(fs.readdirSync(dir), []);
  assertFailures(res, url, [500], /timed out/);
});

test("shot: a navigation error and an unwritable output fail", { skip: noChrome }, async () => {
  const dir = scratch(), refused = "http://127.0.0.1:1/";
  const [nav, unwritable] = await Promise.all([
    shot([refused, path.join(dir, "p"), "430", "932", "500"]),
    shot([PAGE, path.join(dir, "missing", "p"), "430", "932", "500"]),
  ]);
  assertFailures(nav, refused, [500]);
  assertFailures(unwritable, PAGE, [500]);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("shot: SIGTERM with a real browser leaves no process, profile or PNG", { skip: noChrome }, async (t) => {
  let requests = 0;
  const b = browser(t), url = await serve(t, () => requests++), dir = scratch();
  const { child, result } = start("bash", [path.join(TOOLS, "shot.sh"), url, path.join(dir, "p"), "430", "932", "500", "600"], { ...b.env, SHOT_TIMEOUT: "60" });
  await until(() => requests, "the page request");
  child.kill("SIGTERM");
  assert.notEqual((await result).code, 0);
  assert.deepEqual(fs.readdirSync(dir), []);
  await b.assertGone(1);
});

for (const signal of ["SIGINT", "SIGHUP"]) {
  test(`shot: ${signal} stops the browser and its helpers`, { skip: notMac }, async (t) => {
    const b = browser(t, HANGING), dir = scratch();
    const { child, result } = start("bash", [path.join(TOOLS, "shot.sh"), PAGE, path.join(dir, "p"), "430", "932", "500", "600"], { ...b.env, SHOT_TIMEOUT: "10" });
    await until(() => b.profiles().length, "the browser start");
    child.kill(signal);
    assert.notEqual((await result).code, 0);
    await b.assertGone(1);
  });
}

const compiled = {};
const swift = async (name, args) => {
  const bin = path.join(root, name);
  await (compiled[name] ??= promisify(execFile)("swiftc", [path.join(TOOLS, `${name}.swift`), "-o", bin]));
  return run(bin, args);
};
const THUMB = 100, GAP = 6, CAPTION = 16;
const cell = (px, i) => px.area(GAP + i * (THUMB + GAP) + 2, GAP + 2, THUMB - 4, THUMB - 4);
const caption = (px, i) => px.area(GAP + i * (THUMB + GAP), GAP + THUMB, THUMB, CAPTION);
const sheet = (out, images) => swift("sheet", [out, String(images.length), String(THUMB), "1", ...images]);

test("sheet: unreadable images are named, marked in their cell, and exit 1", { skip: noSwift }, async () => {
  const dir = scratch(), out = path.join(dir, "sheet.jpg"), good = fs.readFileSync(GOOD);
  const file = (name, data) => { fs.writeFileSync(path.join(dir, name), data); return path.join(dir, name); };
  const jpeg = path.join(dir, "good.jpg");
  execFileSync("sips", ["-s", "format", "jpeg", GOOD, "--out", jpeg], { stdio: "ignore" });
  const bad = [path.join(dir, "missing.png"), file("corrupt.png", "not an image"), file("empty.png", ""),
    file("truncated.png", good.subarray(0, good.length / 2)), file("truncated.jpg", fs.readFileSync(jpeg).subarray(0, -200))];
  const res = await sheet(out, [GOOD, ...bad, jpeg]);
  assert.equal(res.code, 1, `exit status with unreadable images; stderr: ${res.err}`);
  assert.deepEqual(bad.filter((p) => !res.err.includes(p)), [], "not named on stderr");
  assert.ok(!res.err.includes(GOOD) && !res.err.includes(jpeg), res.err);
  const px = pixels(out), goodMean = mean(cell(px, 0));
  assert.ok(near(goodMean, mean(pixels(GOOD).area(0, 0, 64, 64))));
  assert.ok(near(mean(cell(px, 6)), goodMean), "cells after a bad one are still drawn");
  bad.forEach((p, i) => {
    const area = cell(px, i + 1), colour = mean(area);
    for (const other of [BLACK, [51, 51, 51], goodMean]) assert.ok(distance(colour, other) > 80, `${path.basename(p)} cell is ${colour}`);
    assert.ok(area.some((c) => distance(c, colour) > 150), `${path.basename(p)} cell has no label`);
  });
});

// Camera photos embed a complete thumbnail JPEG, so an end-of-image marker can precede the cut.
test("sheet: a truncated JPEG with an embedded thumbnail is unreadable", { skip: noSwift }, async () => {
  const dir = scratch(), plain = path.join(dir, "plain.jpg");
  execFileSync("sips", ["-s", "format", "jpeg", GOOD, "--out", plain], { stdio: "ignore" });
  const jpeg = fs.readFileSync(plain), app5 = Buffer.from([0xff, 0xe5, 0, 0]);
  app5.writeUInt16BE(jpeg.length + 2, 2);
  const photo = Buffer.concat([jpeg.subarray(0, 2), app5, jpeg, jpeg.subarray(2)]);
  const files = Object.entries({ whole: photo, cutInImage: photo.subarray(0, -200), cutAfterThumbnail: photo.subarray(0, jpeg.length + 40) }).map(([name, data]) => {
    fs.writeFileSync(path.join(dir, `${name}.jpg`), data);
    return path.join(dir, `${name}.jpg`);
  });
  const res = await sheet(path.join(dir, "sheet.jpg"), files);
  assert.deepEqual([res.code, ...files.map((f) => res.err.includes(f))], [1, false, true, true]);
});

test("sheet: all good images exit 0 silently", { skip: noSwift }, async () => {
  const out = path.join(scratch(), "sheet.jpg");
  const res = await sheet(out, [GOOD, GOOD]);
  assert.deepEqual([res.code, res.err], [0, ""]);
  const px = pixels(out);
  assert.deepEqual([px.width, px.height], [2 * (THUMB + GAP) + GAP, THUMB + CAPTION + 2 * GAP]);
  assert.ok(near(mean(cell(px, 1)), mean(pixels(GOOD).area(0, 0, 64, 64))));
});

test("sheet: the caption drops only the last extension", { skip: noSwift }, async () => {
  const dir = scratch();
  const [one, two, otherExtension] = await Promise.all(["a.one.png", "a.two.png", "a.one.jpg"].map(async (name) => {
    const image = path.join(dir, name), out = path.join(dir, `sheet-${name}.jpg`);
    fs.copyFileSync(GOOD, image); // same bytes: only the caption can differ
    assert.equal((await sheet(out, [image])).code, 0);
    return pixels(out);
  }));
  const same = (a, b) => JSON.stringify(caption(a, 0)) === JSON.stringify(caption(b, 0));
  assert.ok(!same(one, two), "a.one.png and a.two.png have the same caption");
  assert.ok(same(one, otherExtension), "a.one.png and a.one.jpg have different captions");
});

test("sheet: bad arguments exit 2 with a message; an unwritable output exits 1", { skip: noSwift }, async () => {
  const dir = scratch(), out = path.join(dir, "sheet.jpg"), max = "9223372036854775807";
  const bad = [[], [out], [out, "2", "100", "1"], [out, "x", "100", "1", GOOD], [out, "0", "100", "1", GOOD], [out, "2", "-5", "1", GOOD],
    [out, "2", "100", "nan", GOOD], [out, "2", "100", "inf", GOOD], [out, "2", "100", "0", GOOD], [out, "2", "100", "1e300", GOOD], [out, max, "100", "1", GOOD], [out, "2", max, "1", GOOD]];
  const results = await Promise.all(bad.map((args) => swift("sheet", args)));
  assert.deepEqual(results.map(({ code, signal, err }, i) => ({ args: bad[i].slice(1, 4), code, signal, message: /usage|too large/i.test(err) })),
    bad.map((args) => ({ args: args.slice(1, 4), code: 2, signal: null, message: true })));
  assert.deepEqual(fs.readdirSync(dir), []);
  const unwritable = path.join(dir, "missing", "sheet.jpg");
  const res = await sheet(unwritable, [GOOD]);
  assert.equal(res.code, 1);
  assert.ok(res.err.includes(unwritable), res.err);
});

const barWidth = (file) => pixels(file).area(0, 16, 128, 1).filter((c) => c[0] > 128).length;

test("frames: close timestamps give one file each, with their own frame", { skip: noSwift }, async () => {
  const dir = scratch();
  const res = await swift("frames", [CLIP, path.join(dir, "f"), "1.00", "1.02", "1.04"]);
  assert.equal(res.code, 0, res.err);
  const files = ["f-1.000s.jpg", "f-1.020s.jpg", "f-1.040s.jpg"];
  assert.deepEqual(fs.readdirSync(dir).sort(), files);
  assert.deepEqual(files.map((f) => barWidth(path.join(dir, f))), [50, 51, 52]);
  assert.match(res.out, /duration 2\b/);
  for (const f of files) assert.ok(res.out.includes(path.join(dir, f)), res.out);
});

test("frames: negative is a fraction of the length, past the end is just before it", { skip: noSwift }, async () => {
  for (const [time, bar] of [["-0.5", 50], ["-0.25", 25], ["99", 95]]) {
    const dir = scratch();
    const res = await swift("frames", [CLIP, path.join(dir, "f"), time]);
    assert.equal(res.code, 0, res.err);
    const files = fs.readdirSync(dir);
    assert.equal(files.length, 1);
    assert.equal(barWidth(path.join(dir, files[0])), bar, time);
  }
});

test("frames: an unreadable video exits 1 and names it", { skip: noSwift }, async () => {
  const dir = scratch(), corrupt = path.join(dir, "corrupt.mp4");
  fs.writeFileSync(corrupt, "not a video");
  for (const video of [corrupt, path.join(dir, "missing.mp4")]) {
    const res = await swift("frames", [video, path.join(dir, "f"), "1"]);
    assert.deepEqual({ code: res.code, signal: res.signal, named: res.err.includes(video) }, { code: 1, signal: null, named: true }, res.err);
  }
  assert.deepEqual(fs.readdirSync(dir), ["corrupt.mp4"]);
});

test("frames: bad arguments exit 2 with the usage and write nothing", { skip: noSwift }, async () => {
  const dir = scratch(), f = path.join(dir, "f");
  const bad = [[], [CLIP], [CLIP, f], [CLIP, f, "abc"], [CLIP, f, "1", "abc"], [CLIP, f, "nan"], [CLIP, f, "inf"], [CLIP, f, ""]];
  const results = await Promise.all(bad.map((args) => swift("frames", args)));
  assert.deepEqual(results.map(({ code, signal, err }, i) => ({ times: bad[i].slice(2), code, signal, usage: /usage/i.test(err) })),
    bad.map((args) => ({ times: args.slice(2), code: 2, signal: null, usage: true })));
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("frames: a frame that cannot be written is reported and the others still come", { skip: noSwift }, async () => {
  const dir = scratch(), blocked = path.join(dir, "f-1.000s.jpg");
  fs.mkdirSync(path.join(blocked, "occupied"), { recursive: true });
  const partial = await swift("frames", [CLIP, path.join(dir, "f"), "1", "0.5"]);
  assert.equal(partial.code, 1, partial.err);
  assert.ok(partial.err.includes(blocked), partial.err);
  assert.equal(barWidth(path.join(dir, "f-0.500s.jpg")), 25);
  const none = await swift("frames", [CLIP, path.join(dir, "missing", "f"), "1", "0.5"]);
  assert.deepEqual([none.code, none.signal, none.lines.length], [1, null, 2], none.err);
});
