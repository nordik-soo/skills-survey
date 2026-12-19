// The survey cutoff (SURVEY_CLOSES_AT).
//
// Once the cutoff passes the survey is CLOSED: the public homepage and survey
// both show the "concluded" notice, and the API refuses every public write
// (start, submission, progress snapshot, timings) with 403 { closed: true }.
// Admin stays reachable, `/api/health` stays up, and an unset or unparseable
// cutoff leaves the survey open so a typo cannot silently shut it down.
//
// The server is started for real (with a database URL that refuses connections)
// because the closed checks must happen BEFORE any database or Turnstile call —
// that is what lets a closed server answer the 403s with the database down.
const fs = require("fs");
const path = require("path");
const net = require("net");
const assert = require("assert");
const { spawn } = require("child_process");
const { mount } = require("./helpers/app-dom.js");

const ROOT = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const SERVER = read(path.join("api", "server.js"));
const APP = read("app.js");

let passed = 0;
const failures = [];
function check(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === "function") return r.then(() => { passed++; }, (e) => failures.push(name + ": " + (e && e.message ? e.message : e)));
    passed++;
  } catch (e) {
    failures.push(name + ": " + (e && e.message ? e.message : e));
  }
  return Promise.resolve();
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

// Start api/server.js on a free port. DATABASE_URL points at a closed port so
// initSchema fails immediately and the pool never touches a real database.
async function startServer(extraEnv) {
  const port = await freePort();
  const env = { ...process.env, PORT: String(port), DATABASE_URL: "postgresql://x:x@127.0.0.1:1/x", ADMIN_PASSCODE: "test-pass", INVITE_ADMIN_PASSCODE: "", SESSION_SECRET: "test-secret", TURNSTILE_SECRET: "" };
  delete env.SURVEY_CLOSES_AT;
  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const child = spawn(process.execPath, [path.join(ROOT, "api", "server.js")], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", (d) => { stdout += d; });
  child.stderr.on("data", (d) => { stderr += d; });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("server exited early: " + stderr.slice(-500));
    try {
      const r = await fetch(base + "/api/health");
      if (r.ok) break;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 100));
  }
  if (Date.now() >= deadline) throw new Error("server did not become ready: " + stderr.slice(-500));
  return {
    base,
    stop: () => new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", () => resolve());
      child.kill();
      setTimeout(() => { try { child.kill("SIGKILL"); } catch (_) {} resolve(); }, 3000);
    }),
    logs: () => ({ stdout, stderr }),
  };
}

const post = (base, p, body) =>
  fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body === undefined ? {} : body) });

function routeBody(marker) {
  const at = SERVER.indexOf(marker);
  if (at < 0) return "";
  const rest = SERVER.slice(at + marker.length);
  const next = rest.search(/\napp\.(get|post|put|delete)\(/);
  return next < 0 ? rest : rest.slice(0, next);
}

async function main() {
  // ── server: cutoff unset → open, close stays fail-open ────────────────────
  {
    const srv = await startServer({});
    try {
      await check("unset cutoff: /api/status reports open with closesAt null", async () => {
        const r = await fetch(srv.base + "/api/status");
        assert.strictEqual(r.status, 200);
        const j = await r.json();
        assert.deepStrictEqual(j, { closed: false, closesAt: null });
      });
      await check("unset cutoff: /api/timings is past the gate (400 bad_respondent, not 403 closed)", async () => {
        const r = await post(srv.base, "/api/timings", {});
        assert.strictEqual(r.status, 400);
        const j = await r.json();
        assert.notStrictEqual(j.closed, true);
      });
    } finally { await srv.stop(); }
  }

  // ── server: invalid cutoff → ignored (fail-open), warning logged ──────────
  {
    const srv = await startServer({ SURVEY_CLOSES_AT: "not-a-date" });
    try {
      await check("invalid cutoff: survey stays open (fail-open)", async () => {
        const j = await (await fetch(srv.base + "/api/status")).json();
        assert.deepStrictEqual(j, { closed: false, closesAt: null });
      });
      await check("invalid cutoff: server logs that it is ignoring the value", async () => {
        assert.ok(/SURVEY_CLOSES_AT is not a valid date/.test(srv.logs().stderr));
      });
    } finally { await srv.stop(); }
  }

  // ── server: future cutoff (with offset) → open, exact epoch exposed ───────
  {
    const iso = "2099-12-20T12:00:00-05:00";
    const expected = 1797786000000 + (79 * 365 + 20) * 86400000; // replaced below with Date.parse
    const srv = await startServer({ SURVEY_CLOSES_AT: iso });
    try {
      await check("future cutoff: /api/status reports open and the offset-aware epoch", async () => {
        const j = await (await fetch(srv.base + "/api/status")).json();
        assert.strictEqual(j.closed, false);
        assert.strictEqual(j.closesAt, Date.parse(iso));
        assert.strictEqual(new Date(j.closesAt).toISOString(), "2099-12-20T17:00:00.000Z");
      });
      await check("future cutoff: writes are past the gate (400 bad_respondent, not 403 closed)", async () => {
        const r = await post(srv.base, "/api/timings", {});
        assert.strictEqual(r.status, 400);
        const p = await post(srv.base, "/api/progress", {});
        assert.notStrictEqual(p.status, 403, "future cutoff must not close /api/progress");
      });
    } finally { await srv.stop(); }
  }

  // ── server: cutoff just passed / just ahead (boundary) ────────────────────
  {
    const past = new Date(Date.now() - 2000).toISOString();
    const srv = await startServer({ SURVEY_CLOSES_AT: past });
    try {
      await check("cutoff in the past: /api/status reports closed", async () => {
        const j = await (await fetch(srv.base + "/api/status")).json();
        assert.strictEqual(j.closed, true);
        assert.strictEqual(j.closesAt, Date.parse(past));
      });
    } finally { await srv.stop(); }
  }
  {
    const ahead = new Date(Date.now() + 3600000).toISOString();
    const srv = await startServer({ SURVEY_CLOSES_AT: ahead });
    try {
      await check("cutoff an hour ahead: /api/status reports open", async () => {
        const j = await (await fetch(srv.base + "/api/status")).json();
        assert.strictEqual(j.closed, false);
        assert.strictEqual(j.closesAt, Date.parse(ahead));
      });
    } finally { await srv.stop(); }
  }

  // ── server: closed → every public write is refused before DB/Turnstile ────
  {
    const srv = await startServer({ SURVEY_CLOSES_AT: "2020-01-01T00:00:00Z" });
    try {
      const writes = [
        ["/api/start", { variant: "HP1", language: "en" }],
        ["/api/submissions", { respondent_id: "3f2b8c1e-9d4a-4b7e-8c15-2a6f0d9e4b31", answers: { consent: "Yes" } }],
        ["/api/progress", { respondent_id: "3f2b8c1e-9d4a-4b7e-8c15-2a6f0d9e4b31", answers: { consent: "Yes" } }],
        ["/api/timings", { respondent_id: "3f2b8c1e-9d4a-4b7e-8c15-2a6f0d9e4b31", timings: [{ question_id: "consent", ms: 1000 }] }],
      ];
      for (const [route, body] of writes) {
        await check("closed: POST " + route + " → 403 closed (no DB, no captcha)", async () => {
          const r = await post(srv.base, route, body);
          assert.strictEqual(r.status, 403, route + " should be refused while closed");
          const j = await r.json();
          assert.strictEqual(j.closed, true);
          if (route === "/api/start" || route === "/api/submissions") assert.strictEqual(j.error, "closed");
          if (route === "/api/progress" || route === "/api/timings") assert.strictEqual(j.reason, "closed");
        });
      }
      await check("closed: health and admin login remain reachable", async () => {
        assert.strictEqual((await fetch(srv.base + "/api/health")).status, 200);
        const r = await post(srv.base, "/api/login", { passcode: "test-pass" });
        assert.strictEqual(r.status, 200);
        assert.strictEqual((await r.json()).ok, true);
      });
      await check("closed: /api/status still reports closed with its epoch", async () => {
        const j = await (await fetch(srv.base + "/api/status")).json();
        assert.strictEqual(j.closed, true);
        assert.strictEqual(j.closesAt, Date.parse("2020-01-01T00:00:00Z"));
      });
    } finally { await srv.stop(); }
  }

  // ── server source: the gate runs first in every public write route ────────
  await check("server: each public write route begins with the closed gate", () => {
    for (const marker of ['app.post("/api/start"', 'app.post("/api/submissions"', 'app.post("/api/progress"', 'app.post("/api/timings"']) {
      const body = routeBody(marker);
      assert.ok(body, "missing route " + marker);
      assert.ok(/isSurveyClosed\(\)/.test(body), marker + " has no closed check");
      const first = body.slice(body.indexOf("{") + 1).trim();
      assert.ok(/^if \(isSurveyClosed\(\)\)/.test(first), marker + " does not gate before any other work");
    }
  });
  await check("server: closed gate precedes Turnstile and the pool in /api/submissions", () => {
    const body = routeBody('app.post("/api/submissions"');
    assert.ok(body.indexOf("isSurveyClosed()") < body.indexOf("verifyTurnstile("));
    assert.ok(body.indexOf("isSurveyClosed()") < body.indexOf("pool.connect("));
  });
  await check("server: /api/status exposes closed + closesAt only", () => {
    const body = routeBody('app.get("/api/status"');
    assert.ok(/closed:\s*isSurveyClosed\(\)/.test(body));
    assert.ok(/closesAt:\s*SURVEY_CLOSES_AT/.test(body));
  });

  // ── client: closed state hides every public screen, admin stays reachable ─
  await check("client: boot fetches /api/status before routing (capped, fail-open)", () => {
    const at = APP.indexOf('fetch("/api/status")');
    assert.ok(at > 0, "app.js never fetches /api/status");
    assert.ok(/Promise\.race/.test(APP.slice(at - 120, at + 260)), "status fetch is not raced against a timeout");
    assert.ok(/catch\s*\(/.test(APP.slice(at, at + 300)), "status fetch failure is not swallowed (fail-open)");
    assert.ok(APP.indexOf("if (s && s.closed) surveyIsClosed = true;") > 0);
    assert.ok(APP.indexOf("route();", at) > at, "route() should run after the status check");
  });
  await check("client: closed public routes render the concluded notice; /admin excluded", () => {
    const re = /if \(surveyIsClosed && !h\.startsWith\("\/admin"\)\) \{[\s\S]*?renderSurvey\(\);[\s\S]*?return;/;
    assert.ok(re.test(APP), "route() does not render the concluded view for closed public routes");
    assert.ok(/if \(surveyIsClosed\) \{ root\.appendChild\(surveyConcludedState\(\)\); return; \}/.test(APP));
    assert.ok(/The survey has successfully concluded and we are no longer accepting responses\./.test(APP));
  });
  await check("client: startSurvey refuses to start and handles a closed reply", () => {
    const at = APP.indexOf("function startSurvey()");
    assert.ok(at > 0);
    const body = APP.slice(at, APP.indexOf("// ── language", at));
    assert.ok(/if \(surveyIsClosed\) \{ go\("#\/survey"\); return; \}/.test(body));
    assert.ok(/if \(d && d\.closed\) \{ surveyIsClosed = true; route\(\); return; \}/.test(body));
  });
  await check("client: a 403 from /api/submissions flips to the concluded notice", () => {
    assert.ok(/if \(r\.status === 403\) \{ surveyIsClosed = true; route\(\); return \{ closed: true \}; \}/.test(APP));
  });

  // ── client behaviour: the async boot status must not clobber live UI ──────
  const UUID = "3f2b8c1e-9d4a-4b7e-8c15-2a6f0d9e4b31";
  const DRAFT_KEY = "sault_survey_draft_v1";
  const ANSWERS = {
    consent: "Yes, I confirm", eligible: "Yes", moved_from: "Other parts of Ontario",
    gender: "Woman", age_group: "25-34", immigration_category: "Permanent resident",
    recent_credential: "College certificate", program_location: "In Canada",
    highest_education: "No", highest_credential: "College certificate",
    highest_completed_location: "In Canada", current_program: "College certificate",
    employed_before: "No, I wasn't employed", home_emp_before: "No",
    employment_status: "Employed full time permanent (30+ hours/week)", intended_job: "No",
    work_barrier_gate: "No", skill_match: "Yes, it matches", work_confidence: "Confident",
    retain_5_years: "Probably yes", recommend_survey: "Yes", gift_card_draw: "No",
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const treeText = (n) => {
    if (!n) return "";
    let t = n._text || "";
    for (const c of n.children || []) t += " " + treeText(c);
    return t.replace(/\s+/g, " ").trim();
  };
  const ok = (json) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(json || { id: UUID }) });
  function openApp(currentId, response) {
    const store = {};
    store[DRAFT_KEY] = JSON.stringify({ answers: Object.assign({}, ANSWERS), currentId, respondentId: UUID });
    const app = mount({ store });
    const calls = [];
    const frames = [];
    app.window.requestAnimationFrame = (fn) => { frames.push(fn); return frames.length; };
    app.window.setTimeout = (fn) => setTimeout(fn, 1);
    app.window.turnstile = {
      render: (box, opts) => { opts.callback("test-token"); return "w1"; },
      remove() {}, reset() {},
    };
    app.window.fetch = (url, opts) => {
      calls.push({ url, body: (opts && opts.body) || "" });
      return response(url, opts);
    };
    app.openSurvey();
    frames.splice(0).forEach((fn) => fn());
    return { app, calls, store, draft: () => store[DRAFT_KEY] };
  }

  await check("client: a late boot status does not wipe the recorded-response card (409 race)", async () => {
    const { app, calls, draft } = openApp("gift_card_draw", (url) => {
      if (url === "/api/profile") return ok();
      if (url === "/api/submissions") return Promise.resolve({ ok: false, status: 409, json: () => Promise.resolve({ error: "already_submitted" }) });
      if (url === "/api/status") return Promise.resolve().then(() => ok({ closed: false, closesAt: null }));
      return ok();
    });
    const submit = app.document.body.querySelector("#btn-submit");
    assert.ok(submit, "the final page did not render");
    submit.onclick();
    await wait(150);
    assert.strictEqual(draft(), undefined, "a 409 left the draft behind");
    assert.ok(app.document.body.querySelectorAll(".champion-trophy").length, "the late boot status wiped the recorded-response card");
    assert.ok(calls.some((c) => c.url === "/api/status"), "the boot status was never requested");
    assert.ok(calls.some((c) => c.url === "/api/submissions"), "the submission was never sent");
  });

  await check("client: closed status arriving after a hashchange flips to the concluded notice", async () => {
    const { app } = openApp("gender", (url) => {
      if (url === "/api/status") return Promise.resolve().then(() => ok({ closed: true, closesAt: Date.parse("2020-01-01T00:00:00Z") }));
      return ok();
    });
    await wait(80);
    const text = treeText(app.document.body);
    assert.ok(/The survey has successfully concluded/.test(text), "the survey stayed open after /api/status said closed");
    assert.ok(!/gender/i.test(text), "a question was still on screen after the survey closed");
  });

  if (failures.length) {
    console.error("\nFAILURES:");
    failures.forEach((f) => console.error("  ✗ " + f));
    throw new Error(failures.length + " survey-close checks failed (" + passed + " passed)");
  }
  console.log("survey close: " + passed + " checks passed");
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  throw e;
});
