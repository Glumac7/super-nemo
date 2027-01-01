import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { assess, score, securityNote, treeOf } from "../lib/gate.mjs";

// The gate's git must not see this machine's git settings.
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = "/dev/null";

const byPath = (p) => score([p], 3, "+x", "");
const byLine = (added, removed = "") => score(["src/list.ts"], 3, added, removed);
const critical = (risk, reason, message) => {
  assert.equal(risk.floor, "CRITICAL", message);
  assert.match(risk.reasons.join("; "), reason, message);
};

// ---------------------------------------------------------------- paths

test("sensitive names in a path are CRITICAL in camelCase, lowercase run-together and split form, and the reason names the path", () => {
  for (const p of [
    "src/SignInForm.swift", "src/signinform.ts", "src/sign-in.ts", "src/LogInView.tsx", "src/userloginform.js", "src/log_in.py",
    "src/OAuthClient.ts", "src/webauthn.ts", "src/auth/index.ts", "src/requireAuth.ts", "src/authorizeUser.go", "src/AuthGuard.ts",
    "src/accessToken.ts", "src/accesstoken.js", "src/access_token.rb", "src/userSession.ts", "src/usersession.ts", "src/session/store.ts",
    "src/resetPassword.ts", "src/pass_word.py", "src/AccessControl.java", "src/access-control.ts", "src/apiKeys.ts", "src/private_key.go",
    "src/fileUpload.ts", "src/stripeWebhook.ts", "src/billingService.ts", "src/adminPanel.tsx", "src/userpermissions.ts", "src/acl.py",
    "db/schema.sql", "db/migrations/0001_init.js", "infra/main.tf", "infra/prod.tfvars", ".github/workflows/ci.yml", "Dockerfile",
  ]) {
    critical(byPath(p), new RegExp(`security-sensitive paths: ${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), p);
  }
});

test("key and access-control names are CRITICAL in lowercase run-together form too", () => {
  const missed = ["src/apikeys.ts", "src/apikey.py", "src/privatekey.go", "src/accesscontrol.ts"].filter((p) => byPath(p).floor !== "CRITICAL");
  assert.deepEqual(missed, []);
});

test("innocent look-alikes are not security-sensitive paths", () => {
  for (const p of ["src/SessionFeedCard.swift", "src/tokens.css", "src/AuthorBio.tsx", "src/authors.ts", "src/UploadIcon.tsx", "src/tokenizer.ts",
    "src/styles/session.scss", "icons/upload.svg", "src/Badminton.ts"]) {
    assert.equal(byPath(p).floor, "LIGHT", `${p}: ${byPath(p).reasons}`);
  }
});

test("sensitive names count however capitals or run-together words split them; words that merely contain them do not", () => {
  const at = (floor, names) => assert.deepEqual(names.filter((n) => byPath(`src/${n}`).floor !== floor), [], floor);
  at("CRITICAL", ["WebHookHandler.ts", "CheckOut.tsx", "ACLs.go", "userACLs.ts", "JWTs.ts", "tokenissuer.ts", "useracl.py", "fileacl.go", "usersso.ts", "oktasso.ts", "usersignin.ts", "passWord.ts",
    "SAMLv2Client.ts", "ACLsHandler.go", "SSOv2.ts", "tokenIsExpired.ts", "weblogin.ts",
    "SocialMediaLogin.tsx", "mediaLogin.ts", "medialogin.ts"]);
  at("LIGHT", ["oracle.ts", "tokenizer.ts", "ORACLE.ts", "LASSO.ts", "espresso.ts", "dialogInput.ts", "designInput.ts", "miracle.ts", "picasso.ts", "lasso.ts", "signage.ts", "blogInfo.ts", "myBlogInfo.ts", "obstacles.ts"]);
});

test("a look-alike exemption does not cover real sensitive names", () => {
  for (const p of ["src/LoginCard.tsx", "src/PasswordRow.swift", "src/session/feed.ts", "src/tokens.ts", "src/SessionCard.ts", "src/UploadForm.tsx"]) {
    assert.equal(byPath(p).floor, "CRITICAL", p);
  }
});

test("several sensitive paths are named, long lists are counted", () => {
  const files = ["src/login.ts", "src/jwt.ts", "src/acl.ts", "src/billing.ts", "src/list.ts"];
  critical(score(files, 5, "+x", ""), /paths: src\/login\.ts, src\/jwt\.ts, src\/acl\.ts and 1 more/);
});

// ---------------------------------------------------------------- changed lines

test("running a regular expression is not a risky construct; executing SQL or a command is", () => {
  for (const l of ["+const m = /a+/.exec(s);", "+const m = /a+/gi.exec(s);", "+while ((m = re.exec(s))) n++;", "+const m = LINE_RE.exec(s);", "+const HEADER = /^#/;\n+const m = HEADER.exec(s);", "+const HEADER = new RegExp(x);\n+HEADER.exec(s);",
    "+namePattern.exec(s)", "+pathRegex.exec(s)"]) assert.equal(byLine(l).floor, "LIGHT", l);
  for (const l of ["+db.exec(sql)", "+DB.exec(sql)", "+cp.exec(cmd)", "+exec(cmd)", "+execSync(cmd)", "+store.exec(q)", "+if (/x/.exec(s)) cp.exec(s)"]) {
    critical(byLine(l), /risky construct `exec/, l);
  }
});

test("removing an access check or a signature check from an innocently named file is CRITICAL", () => {
  for (const l of ["-  requireAuth(req);", "-  if (!isAdmin(user)) return null;", "-  if (user.role !== 'admin') return null;", "-@login_required", "-  if (!user.isAuthenticated) return null;",
    "-  if not user.has_permission('delete'):", "-  authorize(user, 'delete');"]) critical(byLine("+x", l), /access control `/, l);
  for (const l of ["-  const mac = createHmac('sha256', key).update(body).digest();", "-  if (!timingSafeEqual(a, b)) return null;", "-  if not hmac.compare_digest(a, b):", "-  jwt.verify(t, key);"]) {
    critical(byLine("+x", l), /cryptography or verification `/, l);
  }
});

test("access guards in their common forms are CRITICAL, added or removed", () => {
  for (const [guard, named] of [
    ["await checkPermission(user);", "checkPermission("], ["assertCan(user, 'delete');", "assertCan("], ["if (!user.can('delete')) return;", "user.can("],
    ["if (!req.user) return next();", "!req.user"], ["return res.status(401).end();", "res.status(401"], ["abort(403)", "abort(403"],
  ]) {
    for (const risk of [byLine(`+  ${guard}`), byLine("+x", `-  ${guard}`)]) {
      critical(risk, /access control `/, guard);
      assert.ok(risk.reasons.join("; ").includes(named), `${guard}: ${risk.reasons}`);
    }
  }
});

test("guards by role constant, ownership, ability, annotation, exception and middleware are CRITICAL, added or removed", () => {
  for (const l of [
    "if (user.role !== Role.ADMIN) return;", "if (post.ownerId !== req.user.id) return;", "if (doc.userId !== session.user.id) return;", "if (doc.author !== currentUser) return;",
    "if (!canEdit(user, post)) return;", "if not can_delete(user):", "@Authorize", "[Authorize(Roles = \"x\")]", "@PreAuthorize(\"x\")", "before_action :authenticate_user!",
    "throw new ForbiddenError();", "raise PermissionDenied", "router.use(auth);", "app.use(authMiddleware)", "router.get('/x', auth, handler);", "app.delete('/x', [requireLogin], handler);",
    "export default withAuth(handler)", "const session = await auth();", "if (!session) return;", "if (!session?.user) return;", "if (!user) return;", "if user is None:",
    "if (!req.session.userId) return;", "user = Depends(get_current_user)", "@Secured(\"ROLE_X\")", "guard let user else { return }", "redirect(\"/login\")", "res.sendStatus(403)", "return Response.json({}, { status: 403 })", "raise HTTPException(status_code=401)",
  ]) {
    critical(byLine(`+  ${l}`), /access control `/, `added: ${l}`);
    critical(byLine("+x", `-  ${l}`), /access control `/, `removed: ${l}`);
  }
});

test("look-alikes of access guards do not count", () => {
  for (const l of ["if (res.status === 401) showLogin();", "if (response.status == 403) retry();", "res.status(200).json(list);", "res.status(404).end();", "controller.abort();",
    "router.get('/authors', listAuthors);", "app.use(express.json());", "withAuthor(book)", "cancelEdit(x);", "canPlay(video);", "if (role === 'dialog') open();", "redirect('/home');",
    "if (!users.length) return;", "if (!userInput) return;", "return Response.json({}, { status: 404 });", "const n = user.candidates.length;", "checkCanvas(el);", "if (!req.username) return;", "const name = req.user.name;"]) {
    assert.equal(byLine(`+  ${l}`).floor, "LIGHT", l);
    assert.notEqual(byLine("+x", `-  ${l}`).floor, "CRITICAL", `removed: ${l}`);   // a removed "abort" may still be NORMAL
  }
});

test("the result of an access decision is access control, added or removed; a type, a test of it or a comment is not", () => {
  for (const l of ["return Decision(allowed=False, reason=\"late\")", "isAllowed = true;", "\"permitted\": room.owner == guest.name,", "denied: !ok,", "allowed = x === y;", "const allowed = true;",
    "let allowed: boolean = false;", "is_allowed = not late", "'denied': true,", "PERMITTED = False", "allowed = seats >= 2", "isPermitted: false,", "result.allowed = false;", "denied = count != 0", "const disallowed = true;", "userAllowed = true"]) {
    critical(byLine(`+  ${l}`), /access control `/, `added: ${l}`);
    critical(byLine("+x", `-  ${l}`), /access control `/, `removed: ${l}`);
  }
  for (const l of ["allowed: boolean;", "allowed: boolean,", "if (allowed == true) show();", "if (allowed === false) show();", "allowed: Array<string>;", "allowed: Promise<boolean>;", "const allowed = list.length;", "allowed = [\"red\"];", "isAllowed: () => void;",
    "allowed: string[];", "swallowed = true", "shallowed = true", "// allowed = false when late", "# permitted: true", " * denied: !ok", "log(\"not allowed\");", "const isAllowed = (x) => list.includes(x);"]) {
    assert.equal(byLine(`+  ${l}`).floor, "LIGHT", `${l}: ${byLine(`+  ${l}`).reasons}`);
    assert.notEqual(byLine("+x", `-  ${l}`).floor, "CRITICAL", `removed: ${l}`);
  }
});

test("a spending limit that is set, used up or named has its own reason, added or removed; types, charts and comments do not count", () => {
  for (const l of ["max_spend=20", "const maxSpend = 20;", "maxSpend: 20,", "\"max_budget\": 500,", "maxBudgetEur = input;", "MAX_SPEND = 5", "budget -= price;", "budget += refund;", "budget = 100", "let budget = total;",
    "if (sum > spendCap) stop();", "spend_limit: x", "cost_limit = 3", "costCap(3);", "BUDGET_LIMIT=9", "check(budgetCap);", "if total > cost_cap:"]) {
    critical(byLine(`+  ${l}`), /spending limit `/, `added: ${l}`);
    critical(byLine("+x", `-  ${l}`), /spending limit `/, `removed: ${l}`);
  }
  for (const l of ["maxSpend: number;", "max_budget: float", "const maxCost = 3;", "maxCost: 3,", "rows.map(budget => budget.name);", "if (budget == 3) show();", "if (budget === total) show();", "show(budget);", "budget: Budget;", "const spend = 3;", "if (maxSpend === 20) show();",
    "// max_spend = 20", "# the budget -= price step", " * spendCap is set elsewhere"]) {
    assert.equal(byLine(`+  ${l}`).floor, "LIGHT", `${l}: ${byLine(`+  ${l}`).reasons}`);
    assert.notEqual(byLine("+x", `-  ${l}`).floor, "CRITICAL", `removed: ${l}`);
  }
});

test("a decision or a spending limit with a subscript or a type counts when it gets a value; the bare type does not", () => {
  for (const [l, reason] of [
    ["result[\"allowed\"] = False", /access control `/], ["result['denied'] = true;", /access control `/], ["allowed: bool = len(seats) > 2", /access control `/], ["isAllowed: boolean | null = !late;", /access control `/],
    ["permitted: Optional[bool] = True", /access control `/], ["allowed = len(seats) > 2", /access control `/], ["allowed = f(x) == y", /access control `/],
    ["max_spend: float = 10.0", /spending limit `/], ["daily_budget: float = 100", /spending limit `/], ["max_spend: Optional[float] = 3", /spending limit `/], ["budget: number | null = null;", /spending limit `/], ["config[\"max_budget\"] = 3", /spending limit `/],
    ["dailySpendCap = 20", /spending limit `/], ["remaining_budget -= price", /spending limit `/], ["spend_limit_usd: 5", /spending limit `/], ["spendingLimit = 5", /spending limit `/],
  ]) {
    critical(byLine(`+  ${l}`), reason, `added: ${l}`);
    critical(byLine("+x", `-  ${l}`), reason, `removed: ${l}`);
  }
  for (const l of ["allowed: bool", "allowed: Optional[bool]", "isAllowed: boolean | null;", "allowed: Record<string, number>;", "allowed: (x: number) => x > 2,", "max_spend: float", "max_spend: Optional[float]", "daily_budget: float", "budget: number | null;",
    "startCostCapture(page);", "const costCapture = 1;", "const budgetLimitless = 1;"]) {
    assert.equal(byLine(`+  ${l}`).floor, "LIGHT", `${l}: ${byLine(`+  ${l}`).reasons}`);
    assert.notEqual(byLine("+x", `-  ${l}`).floor, "CRITICAL", `removed: ${l}`);
  }
});

test("direct calls of the crypto API are cryptography, added or removed; a digest or a random id alone is not", () => {
  for (const l of ["const ok = crypto.verify(null, body, publicKey, sig);", "const sig = crypto.sign(null, body, key);", "crypto?.verify(a, b, c, d);", "crypto.publicEncrypt(key, data);", "crypto.privateDecrypt(key, data);", "crypto.generateKeyPairSync('ed25519');", "const k = await crypto.generateKey('aes', o, cb);",
    "crypto.createECDH('secp256k1');", "crypto.diffieHellman({ a, b });", "crypto.hkdfSync('sha256', k, s, i, 32);", "crypto.getRandomValues(bytes);", "crypto.randomInt(6);", "import \"crypto/ed25519\"", "import javax.crypto.Mac;", "from Crypto.Cipher import AES"]) {
    critical(byLine(`+  ${l}`), /cryptography or verification `/, `added: ${l}`);
    critical(byLine("+x", `-  ${l}`), /cryptography or verification `/, `removed: ${l}`);
  }
  for (const l of ["const key = crypto.createHash('md5').update(text).digest('hex');", "const id = crypto.randomUUID();", "import \"crypto/sha256\"", "const sign = x > 0 ? 1 : -1;", "verify(form);", "sign(letter);"]) {
    assert.equal(byLine(`+  ${l}`).floor, "LIGHT", `${l}: ${byLine(`+  ${l}`).reasons}`);
    assert.notEqual(byLine("+x", `-  ${l}`).floor, "CRITICAL", `removed: ${l}`);
  }
  critical(byLine("+const key = crypto.createHash('md5').update(password).digest('hex');"), /digest near secrets `/, "a digest of a secret");
});

test("sign and verify imported from crypto are cryptography, whether the import is added, removed or an unchanged line nearby", () => {
  const near = (line, added, removed = "") => score(["src/list.ts"], 3, added, removed, { near: [` ${line}`] });
  for (const source of ["import { sign, verify } from \"node:crypto\";", "const { sign, verify } = require('crypto');"]) {
    for (const call of ["return verify(null, body, key, sig);", "const sig = sign(null, body, key);"]) {
      critical(byLine(`+${source}\n+${call}`), /cryptography or verification `/, `both added: ${call}`);
      critical(byLine("+x", `-${source}\n-${call}`), /cryptography or verification `/, `both removed: ${call}`);
      critical(near(source, `+${call}`), /cryptography or verification `/, `added below the import: ${call}`);
      critical(near(source, "+x", `-${call}`), /cryptography or verification `/, `removed below the import: ${call}`);
    }
    critical(byLine(`+${source}`), /cryptography or verification `/, "the import alone");
  }
  assert.equal(near("import { verify } from \"./forms.js\";", "+return verify(form);").floor, "LIGHT", "another verify");
  assert.equal(near("import { createHash } from \"node:crypto\";", "+show(list);").floor, "LIGHT", "an import nearby without a call");
});

test("SQL writes in the dialects' own forms count when built from values, not with placeholders", () => {
  const V = "${value}";
  for (const [built, bound] of [
    [`db.run(\`INSERT OR REPLACE INTO cache VALUES ('${V}')\`)`, "db.run(\"INSERT OR REPLACE INTO cache VALUES (?)\", [value])"],
    [`db.run(\`INSERT OR IGNORE INTO cache VALUES ('${V}')\`)`, "db.run(\"INSERT OR IGNORE INTO cache VALUES (?)\", [value])"],
    [`q(\`insert ignore into t values (${V})\`)`, "q(\"insert ignore into t values (?)\", [value])"],
    [`q(\`REPLACE INTO t VALUES (${V})\`)`, "q(\"REPLACE INTO t VALUES (?)\", [value])"],
    [`q(\`UPDATE users u SET a = ${V}\`)`, "q(\"UPDATE users u SET a = ?\", [value])"],
    [`q(\`update users as u set u.a = ${V}\`)`, "q(\"update users as u set u.a = $1\", [value])"],
    [`q(\`UPDATE ONLY users SET a = ${V}\`)`, "q(\"UPDATE ONLY users SET a = $1\", [value])"],
    [`q(\`UPDATE OR IGNORE users SET a = ${V}\`)`, "q(\"UPDATE OR IGNORE users SET a = ?\", [value])"],
    ["cur.execute(f\"REPLACE INTO t VALUES ('{x}')\")", "cur.execute(\"REPLACE INTO t VALUES (%s)\", (x,))"],
    ["cur.execute(\"UPDATE users u SET a = %s\" % x)", "cur.execute(\"UPDATE users u SET a = %s\", (x,))"],
  ]) {
    critical(byLine(`+${built}`), /SQL built from values `/, built);
    assert.match(securityNote("write", { path: "src/a.js", content: built }) ?? "", /adds `(INSERT|REPLACE|UPDATE) … /i, `edit-time note: ${built}`);
    assert.equal(byLine(`+${bound}`).floor, "LIGHT", `${bound}: ${byLine(`+${bound}`).reasons}`);
    assert.equal(securityNote("write", { path: "src/a.js", content: bound }), null, bound);
  }
  for (const l of ["+const s = text.replace(a, `${b}`);", "+show(`update ${n} rows`);", "+show(\"Insert a page into the book\");"]) assert.equal(byLine(l).floor, "LIGHT", l);
});

test("lower-case SQL joined from values counts, an English sentence joined the same way does not", () => {
  const missed = ["q = \"update \" + table + \" set a = 1\"", "q = \"update \" + t + \" set \" + col", "q = \"select id, \" + cols"].filter((l) => !/SQL built from values `/.test(byLine(`+${l}`).reasons.join()));
  assert.deepEqual(missed, []);
  for (const l of ["show(\"update \" + n + \" files\")", "show(\"update \" + n + \" set of files\")", "show(\"select a \" + kind)"]) assert.equal(byLine(`+${l}`).floor, "LIGHT", `${l}: ${byLine(`+${l}`).reasons}`);
});

test("a budget changed through a subscript is a spending limit, comparing it is not", () => {
  const l = "cfg[\"budget\"] -= 5";
  critical(byLine(`+${l}`), /spending limit `/, "added");
  critical(byLine("+x", `-${l}`), /spending limit `/, "removed");
  assert.equal(byLine("+if (cfg[\"budget\"] == 5) show();").floor, "LIGHT");
});

test("a decision or a spending limit set with := counts like one set with =", () => {
  for (const [l, reason] of [["allowed := true", /access control `/], ["isAllowed := user == owner", /access control `/], ["maxSpend := 20", /spending limit `/], ["budget := 5", /spending limit `/]]) {
    critical(byLine(`+  ${l}`), reason, `added: ${l}`);
    critical(byLine("+x", `-  ${l}`), reason, `removed: ${l}`);
  }
});

test("names of tool-approval settings are agent permissions in every spelling, added or removed", () => {
  for (const l of [
    "approvalMode: 'write',", "approval_mode = \"never\"", "approval-mode: ask", "APPROVAL_MODE=ask", "\"tools.approvalMode\": \"Auto-approve\",", "\"tools.approval.eval\": \"prompt\",", "const { toolsApproval } = config;",
    "autoApprove: true,", "auto_approve = true", "yesNo(p, \"Auto-approve every command?\")", "AUTO_APPROVE=1", "setAutoApprove(true);", "const mode = \"yolo\";", "args.push(\"--yolo\");", "YOLO=1",
    "skipPermissions: true,", "skip_permissions: true", "claude --dangerously-skip-permissions", "dangerouslySkipPermissions: true,", "mode: 'bypassPermissions',", "bypass_permissions = true",
    "permissionMode: 'plan',", "permission_mode: plan", "claude --permission-mode plan", "denyRules.push(rule);", "deny_rules: []", "deny_patterns:", "DENY_PATTERNS = []", "denyList: [],", "deny-list:", "log(\"3 deny rules\")",
    "allowRules: [],", "allow_rules: []", "allow-patterns:", "allowPatterns: [],", "allowList: [],", "allow_list: []", "allowedTools: ['Read'],", "allowed_tools: [Read]", "--allowed-tools Read", "disallowedTools: ['Bash'],", "disallowed_tools: [Bash]",
  ]) {
    critical(byLine(`+  ${l}`), /agent permissions `/, `added: ${l}`);
    critical(byLine("+x", `-  ${l}`), /agent permissions `/, `removed: ${l}`);
  }
});

test("one-use sign-in links, codes and tokens have their own reason in every spelling, in code and in comments, added or removed", () => {
  const spellings = (a, b) => [[...a, b].join("_"), [...a, b].join("-"), `${a.join("-")} ${b}`, [...a, b].join("_").toUpperCase(), [...a, b].map((w, i) => (i ? w[0].toUpperCase() + w.slice(1) : w)).join("")];
  const names = [["sign", "in"], ["signin"], ["login"], ["magic"], ["one", "time"], ["one", "use"], ["single", "use"], ["single", "time"]]
    .flatMap((a) => ["link", "url", "code", "password", "passcode", "token"].flatMap((b) => spellings(a, b)));
  for (const l of [...names.map((n) => `show("${n}");`), "const oneTimeLink = make();", "openLoginUrl(card);", "send(\"Your sign-in links\");", "location.href = loginUrl;",
    "// send the magic link", "# the login token is short", " * A single-use link for guests", "/* one-time code */", "const url = make(); // one use link", "<!-- sign in link -->",
    "// passwordless link", "show(\"passwordless code\");", "const passwordlessLink = make();", "passwordless_code = make()"]) {
    critical(byLine(`+  ${l}`), /one-use sign-in `/, `added: ${l}`);
    critical(byLine("+x", `-  ${l}`), /one-use sign-in `/, `removed: ${l}`);
  }
});

test("ordinary words around approval and sign-in do not count, nor do comments about approval", () => {
  for (const l of ["show(\"Open the login page\");", "const loginPage = 1;", "<p>Sign in to continue</p>", "show(\"one-time setup\");", "const oneTimeSetup = 1;", "const magicNumber = 7;", "show(\"Link to the login page\");",
    "allow(x);", "show(\"We allow late changes\");", "const allowed = 3;", "deny(x);", "approve(invoice);", "show(\"Approve the invoice\");", "const approved = list.length;", "const mode = \"dark\";", "skip(3);", "const autoSave = 1;",
    "const permissionModel = 1;", "const approvalModel = 1;", "load(\"yolov8n.pt\");", "show(\"embryology\");", "const allowedTooltip = 1;", "const allowListener = 1;", "show(\"Design in code\");",
    ...["design in code", "redesign in code", "assign in code", "a single-user link", "a single use case", "one-time setup", "the plugin url", "the signing link", "the login page"].flatMap((w) => [`// ${w}`, `show("${w}");`]),
    "// approvalMode is set elsewhere", "# yolo is off by default", " * the denyRules come first"]) {
    assert.equal(byLine(`+  ${l}`).floor, "LIGHT", `${l}: ${byLine(`+  ${l}`).reasons}`);
    assert.notEqual(byLine("+x", `-  ${l}`).floor, "CRITICAL", `removed: ${l}`);
  }
});

test("withMac is not an hmac; real hmac names are, also next to it", () => {
  for (const l of ["withMac(list);", "const withMac = devices.length;", "row.withMac = 1;"]) {
    assert.equal(byLine(`+  ${l}`).floor, "LIGHT", l);
    assert.notEqual(byLine("+x", `-  ${l}`).floor, "CRITICAL", `removed: ${l}`);
  }
  for (const l of ["createHmac('sha256', k)", "hmac.new(k, m)", "HMACSHA256(k)", "hmac_sha256(k, m)", "Mac.getInstance(\"HmacSHA256\")", "verifyHMAC(m)", "withHmac(m)", "with_hmac(m)", "withMac(createHmac('sha256', k))"]) {
    critical(byLine(`+  ${l}`), /cryptography or verification `/, `added: ${l}`);
    critical(byLine("+x", `-  ${l}`), /cryptography or verification `/, `removed: ${l}`);
  }
});

test("only a receiver that is clearly a regular expression excuses .exec(", () => {
  for (const l of ["+HEADER.exec(s)", "+DATABASE.exec(x)", "+TERMINAL.exec(x)", "+POSTGRES.exec(x)", "+CONTAINER.exec(x)", "+STORE.exec(x)",
    "+const DB = open();\n+const LINE = /x/;\n+DB.exec(q)", "+// DB = /x/\n+DB.exec(q)", "+PG.exec(x)", "+KNEX.exec(x)", "+BASH.exec(x)", "+MAIN_DB.exec(x)", "+Core.exec(x)"]) critical(byLine(l), /risky construct `exec/, l);
});

test("a comment about a check is not a check, but code behind a closed comment is", () => {
  for (const l of ["+// eval(x) is not used here", "+ * requireAuth(req) runs first", "+# subprocess is not needed"]) assert.equal(byLine(l).floor, "LIGHT", l);
  for (const l of ["+/* fine */ eval(input)", "+*/ eval(input)"]) assert.equal(byLine(l).floor, "CRITICAL", l);
});

test("code that starts like a comment counts: private members, interpolation, a product and generator methods", () => {
  // [line, its reason, whether removing it counts too: a risky construct counts only when added]
  const wrong = [
    ["#key: Buffer = crypto.randomBytes(32);", /cryptography or verification `/, true], ["#key?: Buffer = crypto.randomBytes(32);", /cryptography or verification `/, true], ["#isAdmin: boolean = false;", /access control `/, true],
    ["#run: unknown = eval(input);", /risky construct `/], ["#run<T>(input: T) { return eval(input); }", /risky construct `/], ["#{eval(params[:x])}", /risky construct `/], ["* eval(x)", /risky construct `/],
    ["*walk<T>(input: T): Generator<T> { yield eval(input); }", /risky construct `/], ["* walk<T>(input: T): Generator<T> { yield eval(input); }", /risky construct `/], ["* walk<T>(req: T) { requireAuth(req); }", /access control `/, true],
  ].flatMap(([l, reason, removed]) => [[`added: ${l}`, byLine(`+  ${l}`), reason], ...(removed ? [[`removed: ${l}`, byLine("+x", `-  ${l}`), reason]] : [])])
    .filter(([, risk, reason]) => risk.floor !== "CRITICAL" || !reason.test(risk.reasons.join("; "))).map(([label]) => label);
  assert.deepEqual(wrong, []);
});

test("comments that name a check or a call stay innocent, added and removed", () => {
  for (const l of ["# subprocess is not needed", "#subprocess is not needed", "#TODO: call eval(x) later", "# eval(x)", " * requireAuth(req) runs first", " * eval(x) is not used here", " * Calls requireAuth(req).", "// #key: Buffer = crypto.randomBytes(32);"]) {
    assert.equal(byLine(`+${l}`).floor, "LIGHT", `${l}: ${byLine(`+${l}`).reasons}`);
    assert.notEqual(byLine("+x", `-${l}`).floor, "CRITICAL", `removed: ${l}`);
  }
});

test("whether a 400 KB line is a comment is found in bounded time", () => {
  for (const start of ["*", "* a", "* a(", "* a()", "* a<", "* a<b>", "* a<b>(", "* a() {", "#", "#a", "#a:", "#a?:", "#a: b", "#a<", "#{", "/*", "/* a */", "*/"]) {
    for (const unit of [")", " ", "\t", ") ", ")\t", "()", "(", "<", "> ", ">", ":", "= ", "*/ "]) {
      const began = performance.now();
      byLine(`+${start}${unit.repeat(400_000 / unit.length)}x`, `-${start}${unit.repeat(400_000 / unit.length)}`);
      const ms = Math.round(performance.now() - began);
      assert.ok(ms < 2000, `${start} and ${JSON.stringify(unit)}: took ${ms} ms`);
    }
  }
});

test("innerHTML counts only when its content is dynamic", () => {
  for (const l of ["+el.innerHTML = '';", "+el.innerHTML = \"<b>Hi</b>\";", "+el.innerHTML = `<b>Hi</b>`;", "+if (el.innerHTML === html) return;"]) assert.equal(byLine(l).floor, "LIGHT", l);
  for (const l of ["+el.innerHTML = html;", "+el.innerHTML += html;", "+el.innerHTML = `<b>${name}</b>`;", "+el.innerHTML = '<b>' + name;", "+el.outerHTML = html;", "+el.insertAdjacentHTML('beforeend', html);"]) {
    critical(byLine(l), /dynamic HTML `/, l);
  }
});

test("SQL counts when it is built from values, not when it uses placeholders", () => {
  for (const l of ["+db.query('SELECT * FROM users WHERE id = ?', [id])", "+db.query('SELECT * FROM users WHERE id = $1', [id])", "+cur.execute('SELECT * FROM users WHERE id = %s', (id,))",
    "+db.run('INSERT INTO users VALUES (?, ?)', a, b)", "+<select name=\"from\">"]) assert.equal(byLine(l).floor, "LIGHT", l);
  for (const l of ["+db.query(`SELECT * FROM users WHERE id = ${id}`)", "+db.query('SELECT * FROM users WHERE id = ' + id)", "+cur.execute('SELECT * FROM users WHERE id = %s' % id)",
    "+cur.execute(f\"UPDATE users SET name = '{name}'\")", "+cur.execute('INSERT INTO users VALUES ({})'.format(x))"]) critical(byLine(l), /SQL built from values `/, l);
});

test("a lockfile's random integrity values are not findings; packages, code and names next to one are", () => {
  const inLock = (l) => score(["package-lock.json"], 2, l, "");
  const hash = `jwtHMACbcrypt${"A1b2C3d4+/".repeat(8)}==`.slice(0, 88);
  for (const l of [`+      "integrity": "sha512-${hash}",`, `+    resolution: {integrity: sha512-${hash}}`, `+example.org/x v1.0.0 h1:jwt${"Ab1+".repeat(10)}=`]) assert.deepEqual(inLock(l).reasons, ["build/config/manifest change"], l);
  critical(inLock("+    \"node_modules/bcrypt\": {"), /cryptography or verification `bcrypt`/);
  critical(byLine(`+const k = "sha512-${hash}"; eval(input)`), /risky construct `eval/);
  critical(byLine("+const k = \"sha512-\" + jwt.sign(t);"), /cryptography or verification `jwt`/);
});

test("printf-style SQL is built from values; driver placeholders are not", () => {
  for (const l of ["q := fmt.Sprintf(\"SELECT * FROM users WHERE id = %s\", id)", "$q = sprintf('SELECT * FROM users WHERE id = %d', $id);", "String q = String.format(\"DELETE FROM users WHERE id = %s\", id);",
    "q = format(\"INSERT INTO users VALUES (%s)\", x)", "util.format('UPDATE users SET a = %s', x)"]) {
    critical(byLine(`+${l}`), /SQL built from values `/, l);
    assert.match(securityNote("write", { path: "src/a.js", content: l }) ?? "", /adds `(SELECT|DELETE|INSERT|UPDATE) … /, `edit-time note: ${l}`);
  }
  for (const l of ["cur.execute(\"SELECT * FROM users WHERE id = %s\", (id,))", "cur.execute(\"UPDATE users SET a = %s\", [x])", "db.query('SELECT format FROM files WHERE id = ?', [id])"]) {
    assert.equal(byLine(`+${l}`).floor, "LIGHT", l);
    assert.equal(securityNote("write", { path: "src/a.js", content: l }), null, l);
  }
});

// Each SQL text in every form it reaches the gate: a diff, a written file, a patch with + lines and an open-header patch.
function sqlForms(lines, end) {
  const text = lines.join(end);
  const added = lines.map((l) => `+${l}`).join(end);
  const note = (tool, input) => securityNote(tool, input) ?? "";
  return {
    floor: byLine(added),
    notes: {
      write: note("write", { path: "src/a.js", content: text }),
      "+ patch": note("edit", { input: `[src/a.js#AB12]\n${added}` }),
      "open patch": note("edit", { input: `${"@@"}:open src/a.js\n${"@@"}:find\nold\n${"@@"}:rep\n${text}` }),
    },
  };
}

test("SQL built from values over two lines counts, with LF and CRLF line ends", () => {
  for (const lines of [
    ["q := fmt.Sprintf(", "  \"SELECT * FROM users WHERE id = %s\",", "  id)"], ["q = String.format(", "  \"DELETE FROM users WHERE id = %s\", id);"],
    ["q = 'SELECT * FROM users WHERE id = '", "  + id;"], ["q = 'SELECT * FROM users WHERE id = ' +", "  id;"], ["q = \"SELECT * FROM users WHERE id = %s\"", "  % id"],
    ["q = \"UPDATE users SET name = '{}'\"", "  .format(name)"], ["String q = \"SELECT * FROM users WHERE id = %s\"", "  .formatted(id);"], ["String q = \"SELECT * FROM users WHERE id = %s\".formatted(id);"],
    ["q = \"\"\"SELECT * FROM users WHERE id = %s", "\"\"\" % uid"], ["q = \"\"\"", "  SELECT * FROM users WHERE id = {}", "  \"\"\".format(uid)"], ["q = '''DELETE FROM users WHERE id = %s", "''' % uid"],
    // an f-string on the next line continues the statement
    ["cur.execute(\"SELECT * FROM users \"", "            f\"WHERE id = {uid}\")"], ["q = ('DELETE FROM users '", "  f'WHERE name = {name}')"], ["q = (", "  \"UPDATE users SET a = 1 \"", "  rf\"WHERE id = {uid}\"", ")"],
    ["q = (\"SELECT name \"  ", "\tF\"FROM {table}\")"],
  ]) {
    for (const end of ["\n", "\r\n"]) {
      const label = JSON.stringify(lines.join(end));
      const { floor, notes } = sqlForms(lines, end);
      critical(floor, /SQL built from values `/, label);
      for (const [form, note] of Object.entries(notes)) assert.match(note, /adds `(SELECT|DELETE|UPDATE) … /, `${form}: ${label}`);
    }
  }
});

test("driver placeholders over two lines, and unrelated neighbours, are not SQL built from values", () => {
  for (const lines of [
    ["cur.execute(", "  \"SELECT * FROM users WHERE id = %s\",", "  (id,))"], ["cur.execute(\"UPDATE users SET a = %s\",", "  [x])"],
    ["cur.execute(\"\"\"SELECT * FROM users WHERE id = %s", "\"\"\", (uid,))"], ["cur.execute(\"\"\"", "  UPDATE users SET a = %s", "\"\"\", (x,))"], ["db.query(", "  'SELECT * FROM users WHERE id = ?',", "  [id])"],
    ["printf(\"hi\");", "db.query(\"SELECT a FROM users\")"], ["q = 'SELECT a FROM users'", "const n = 1 + id;"],
    // the next line continues without a value, belongs to another argument or statement, or is not an f-string
    ["cur.execute(\"SELECT * FROM users \"", "  \"WHERE id = %s\", (uid,))"], ["cur.execute(\"SELECT * FROM users \"", "  f\"WHERE id = 1\")"], ["run(\"SELECT a FROM users\",", "  f\"job {name}\")"],
    ["q = \"SELECT a FROM users\"", "log(f\"took {ms}\")"], ["q = \"SELECT a FROM users\"", "f = {\"a\": 1}"], ["q = (\"SELECT a FROM users \"", "  \"WHERE b = '{}'\")"], ["print(\"select a file\"", "  f\"from {folder}\")"],
  ]) {
    for (const end of ["\n", "\r\n"]) {
      const label = JSON.stringify(lines.join(end));
      const { floor, notes } = sqlForms(lines, end);
      assert.equal(floor.floor, "LIGHT", `${label}: ${floor.reasons}`);
      for (const [form, note] of Object.entries(notes)) assert.equal(note, "", `${form}: ${label}`);
    }
  }
});

test("a comment ends at every character that ends a JavaScript line", () => {
  for (const end of ["\r", "\u2028", "\u2029"]) {
    critical(byLine(`+// fine${end}eval(input);`), /risky construct `eval/, JSON.stringify(end));
    critical(byLine("+x", `-// fine${end}requireAuth(req);`), /access control `requireAuth/, JSON.stringify(end));
  }
  critical(byLine("+  * run(input) { eval(input) }"), /risky construct `eval/, "a generator method is not a comment line");
});

// ---------------------------------------------------------------- real diffs

// remove: files of `before` that are gone afterwards (with the same text under a new name, a rename); config: git settings of the repository.
function diffOf(t, before, after, { remove = [], config = {} } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sn-risk-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  for (const [key, value] of Object.entries(config)) execFileSync("git", ["config", key, value], { cwd: dir });
  const put = (files) => {
    for (const [f, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), text);
    }
    return treeOf(dir);
  };
  const base = put(before);
  for (const f of remove) fs.rmSync(path.join(dir, f));
  return assess(dir, base, put(after));
}

test("moving a file counts under its old name and location too", (t) => {
  const text = numbered(200);
  const move = (from, to, content) => diffOf(t, { [from]: content }, { [to]: content }, { remove: [from] });
  critical(move("src/authGuard.js", "src/util.js", text), /paths: src\/authGuard\.js/, "a sensitive name disappears");
  critical(move("src/util.js", "src/authGuard.js", text), /paths: src\/authGuard\.js/, "a sensitive name appears");
  critical(move("src/authGuard.js", "test/util.test.js", text), /paths: src\/authGuard\.js/, "production code moved among the tests");
  critical(move("test/run.test.js", "src/run.js", `${text}eval(input);\n`), /risky construct `eval\(/, "a test becomes production code");
  assert.equal(move("src/list.js", "src/util.js", text).floor, "LIGHT", "200 harmless lines");
});

test("git settings and .gitattributes cannot hide changed lines", (t) => {
  const before = { "a.js": "1\n", "src/util.js": "requireAuth(req);\nshow();\n" };
  const settings = [
    ["color.ui", { config: { "color.ui": "always" } }], ["color.diff", { config: { "color.diff": "always" } }], ["noprefix", { config: { "diff.noprefix": "true" } }],
    ["external diff", { config: { "diff.external": "true" } }], ["textconv", { config: { "diff.x.textconv": "true" }, attributes: "*.js diff=x\n" }],
    ["-diff", { attributes: "*.js -diff\n" }], ["binary", { attributes: "*.js binary\n" }],
  ];
  for (const [name, { config, attributes }] of settings) {
    for (const existing of [true, false]) {   // the attributes were there before, or come with the change
      const attr = attributes ? { ".gitattributes": attributes } : {};
      const diff = (after) => diffOf(t, { ...before, ...(existing ? attr : {}) }, { ...attr, ...after }, { config });
      critical(diff({ "src/new.js": "eval(input);\n" }), /risky construct `eval\(/, `${name}: added`);
      critical(diff({ "src/util.js": "show();\n" }), /access control `requireAuth/, `${name}: removed`);
      assert.match(diff({ "src/new.js": numbered(60) }).reasons.join("; "), /changed lines/, `${name}: size`);
    }
  }
});

test("a NUL byte in a source file does not hide its lines", (t) => {
  critical(diffOf(t, { "a.js": "1\n" }, { "src/new.js": "// \0\neval(input);\n" }), /risky construct `eval\(/);
});

test("a real binary is not read as code and stays cheap", (t) => {
  const image = Buffer.alloc(20_000_000, "\0\x01eval(input);\n");
  const start = performance.now();
  const risk = diffOf(t, { "a.js": "1\n" }, { "src/data.bin": image });
  const ms = Math.round(performance.now() - start);
  assert.equal(risk.floor, "LIGHT", risk.reasons.join("; "));
  assert.ok(ms < 5000, `took ${ms} ms`);
});

// Puts a git on PATH whose `cat-file` runs this shell code ($GIT is the real git); everything else is the real git.
function fakeCatFile(t, code) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sn-fakegit-"));
  const PATH = process.env.PATH;
  t.after(() => { process.env.PATH = PATH; fs.rmSync(bin, { recursive: true, force: true }); });
  const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nGIT='${git}'\ncase "$*" in *cat-file*) ${code};; esac\nexec "$GIT" "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${bin}${path.delimiter}${PATH}`;
}

test("a deleted font is harmless, a deleted source file with a NUL byte is not, also with an older git's wording", (t) => {
  const font = Buffer.from("wOF2\0\x01\0\0eval(input);\n", "latin1");
  const check = () => {
    for (const f of ["src/fonts/a.woff2", "public/a.ttf"]) {
      assert.equal(diffOf(t, { "a.js": "1\n", [f]: font }, {}, { remove: [f] }).floor, "LIGHT", `deleted ${f}`);
      assert.equal(diffOf(t, { "a.js": "1\n" }, { [f]: font }).floor, "LIGHT", `added ${f}`);
    }
    critical(diffOf(t, { "a.js": "1\n", "src/x.js": "// \0\nshow();\n" }, {}, { remove: ["src/x.js"] }), /binary data \(a NUL byte\) in source files: src\/x\.js/);
  };
  check();
  fakeCatFile(t, "\"$GIT\" \"$@\" 2>/dev/null && exit 0; echo 'fatal: Not a valid object name' >&2; exit 128");
  check();
});

test("a git failure while looking for binary data is an error, not a harmless change", (t) => {
  fakeCatFile(t, "echo 'fatal: simulated failure' >&2; exit 128");
  assert.throws(() => diffOf(t, { "a.js": "1\n" }, { ".gitattributes": "*.x -diff\n", "src/new.x": "eval(input);\n" }), /simulated failure/);
});

test("path names with pathspec characters are read literally", (t) => {
  for (const f of ["app/[id]/page.tsx", "app/[...slug]/page.tsx", "src/*.js", ":!x/y.js", "src/a b.js"]) {
    critical(diffOf(t, { "a.js": "1\n" }, { [f]: "eval(input);\n" }), /risky construct `eval\(/, f);
    assert.equal(diffOf(t, { "a.js": "1\n" }, { [f]: "export const x = 1;\n" }).floor, "LIGHT", f);
  }
});

test("a non-ASCII path is judged by its name and by its lines", (t) => {
  critical(diffOf(t, { "a.js": "1\n" }, { "src/größe/login.js": "export const x = 1;\n" }), /paths: src\/größe\/login\.js/);
  critical(diffOf(t, { "src/übersicht.js": "requireAuth(req);\nshow();\n" }, { "src/übersicht.js": "show();\n" }), /access control `requireAuth/);
  assert.equal(diffOf(t, { "a.js": "1\n" }, { "src/übersicht.js": "export const x = 1;\n" }).floor, "LIGHT");
});

test("a sensitive line behind more than 400 KB of diff still counts, added or removed", (t) => {
  const filler = "export const value = 12345;\n".repeat(20_000);
  assert.ok(filler.length > 500_000);
  critical(diffOf(t, { "a.js": "1\n" }, { "src/data.js": `${filler}eval(input);\n` }), /risky construct `eval\(/);
  critical(diffOf(t, { "src/data.js": `${filler}requireAuth(req);\n` }, { "src/data.js": "export const value = 1;\n" }), /access control `requireAuth/);
});

// Twenty-five harmless lines with some of them (by number) replaced; line 15 is the one that changes.
const around = (lines, changed) => `${Array.from({ length: 25 }, (_, i) => lines[i + 1] ?? (i + 1 === 15 ? changed : `step(${i + 1});`)).join("\n")}\n`;
const changeNear = (t, lines) => diffOf(t, { "src/guests.js": around(lines, "const url = make(guest);") }, { "src/guests.js": around(lines, "const url = make(guest, room);") });

test("a one-use sign-in named only in a comment that is added or removed makes the change CRITICAL", (t) => {
  const code = "export const invite = (guest) => mail(guest, url);\n";
  const comment = "// The guest opens this single-use link and is in.\n";
  critical(diffOf(t, { "a.js": "1\n" }, { "src/guests.js": comment + code }), /^one-use sign-in `single-use link`$/, "added");
  critical(diffOf(t, { "src/guests.js": comment + code }, { "src/guests.js": code }), /^one-use sign-in `single-use link`$/, "removed");
  assert.equal(diffOf(t, { "a.js": "1\n" }, { "src/guests.js": code }).floor, "LIGHT", "control: the code alone");
  assert.equal(diffOf(t, { "a.js": "1\n" }, { "test/guests.test.js": comment, "README.md": comment }).floor, "LIGHT", "tests and docs carry no risk");
});

test("an unchanged line that names a one-use sign-in counts within 10 lines of the change, not beyond", (t) => {
  for (const line of ["// one-time code for guests", "const loginUrl = base;"]) {
    for (const n of [5, 14, 16, 25]) critical(changeNear(t, { [n]: line }), /^one-use sign-in `/, `${line} on line ${n}, change on line 15`);
    assert.equal(changeNear(t, { 4: line }).floor, "LIGHT", `${line} 11 lines above`);
  }
  assert.equal(changeNear(t, { 14: "// design in code", 16: "// a single-user link" }).floor, "LIGHT", "look-alikes");
});

test("unchanged lines around a change give no other reason", (t) => {
  const risky = ["eval(input);", "requireAuth(req);", "jwt.verify(t, key);", "el.innerHTML = html;", "db.query(`SELECT a FROM t WHERE x = ${id}`);", "const approvalMode = 1;", "const h = createHash(password);", "allowed = false;", "budget -= price;", "try { run(); } catch (e) { throw e; }"];
  const near = Object.fromEntries(risky.map((l, i) => [i + 5, l]));
  const risk = changeNear(t, near);
  assert.deepEqual([risk.floor, risk.reasons, risk.errorHandling], ["LIGHT", ["small change"], false]);
  assert.deepEqual(changeNear(t, { ...near, 16: "// magic link" }).reasons, ["one-use sign-in `magic link`"]);
});

// ---------------------------------------------------------------- size

const numbered = (n, word = "value") => Array.from({ length: n }, (_, i) => `export const ${word}${i} = ${i};\n`).join("");

test("the size floor counts changed lines of production code: up to 50 stay LIGHT, 51 are NORMAL", (t) => {
  const start = { "src/list.js": numbered(60, "old") };
  const changed = (n) => ({ "src/list.js": numbered(n, "neu") + numbered(60, "old").split("\n").slice(n).join("\n") });
  assert.equal(diffOf(t, { "a.js": "1\n" }, { "src/new.js": numbered(50) }).floor, "LIGHT", "50 added");
  assert.equal(diffOf(t, { "a.js": "1\n" }, { "src/new.js": numbered(51) }).floor, "NORMAL", "51 added");
  assert.equal(diffOf(t, start, changed(25)).floor, "LIGHT", "25 replaced: 25 added and 25 removed");
  assert.equal(diffOf(t, start, changed(26)).floor, "NORMAL", "26 replaced: removed lines count too");
});

test("tests, fixtures and docs never raise the size floor", (t) => {
  const base = { "a.js": "1\n" };
  const extra = {
    "test/list.test.js": numbered(200), "src/__tests__/a.test.ts": numbered(200), "test/fixtures/rows.js": numbered(500), "src/__snapshots__/a.snap": numbered(500),
    "README.md": "line\n".repeat(500), "docs/guide.md": "line\n".repeat(500),
  };
  assert.equal(diffOf(t, base, { "src/new.js": numbered(20), "test/list.test.js": numbered(200) }).floor, "LIGHT", "20 production and 200 test lines");
  assert.equal(diffOf(t, base, { "src/new.js": numbered(20), ...extra }).floor, "LIGHT", "over 400 lines, 20 of them production");
  assert.equal(diffOf(t, base, extra).floor, "LIGHT", "no production line at all");
  assert.equal(diffOf(t, base, { "src/new.js": numbered(51), "test/list.test.js": numbered(1) }).floor, "NORMAL", "tests do not hide production lines");
});

test("a lockfile is a config change, but its lines do not make the change large", (t) => {
  const risk = diffOf(t, { "a.js": "1\n" }, { "src/new.js": numbered(20), "package-lock.json": "{}\n".repeat(900) });
  assert.equal(risk.floor, "NORMAL");
  assert.deepEqual(risk.reasons, ["build/config/manifest change"]);
});

test("a moved file counts only its changed lines, under a non-ASCII name too", (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sn-risk-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "old.js"), numbered(200));
  const base = treeOf(dir);
  fs.renameSync(path.join(dir, "old.js"), path.join(dir, "größe.js"));
  fs.appendFileSync(path.join(dir, "größe.js"), "export const last = 1;\n");
  assert.equal(assess(dir, base, treeOf(dir)).floor, "LIGHT");
  fs.appendFileSync(path.join(dir, "größe.js"), numbered(60, "more"));
  assert.equal(assess(dir, base, treeOf(dir)).floor, "NORMAL");
});

test("more than 2 code files are NORMAL; test files do not count as code files", (t) => {
  const code = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`src/part${i}.js`, "export const x = 1;\n"]));
  const tests = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`test/part${i}.test.js`, "export const x = 1;\n"]));
  assert.equal(diffOf(t, { "a.js": "1\n" }, { ...code(2), ...tests }).floor, "LIGHT");
  assert.equal(diffOf(t, { "a.js": "1\n" }, code(3)).floor, "NORMAL");
});

test("more than 400 production lines or more than 15 code files are reported as a large change", (t) => {
  const many = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`src/part${i}.js`, "export const x = 1;\n"]));
  for (const after of [{ "src/new.js": numbered(401) }, many]) {
    const risk = diffOf(t, { "a.js": "1\n" }, after);
    assert.equal(risk.floor, "NORMAL");
    assert.match(risk.reasons.join("; "), /large change/);
  }
  assert.doesNotMatch(diffOf(t, { "a.js": "1\n" }, { "src/new.js": numbered(400) }).reasons.join("; "), /large change/);
});

// ---------------------------------------------------------------- time

// Linear scans of these take milliseconds; a pattern that rescans the line from every repeat takes many seconds.
for (const [name, unit] of [
  ["plain text", "a"], ["words", "lorem ipsum "], ["SQL keywords", "SELECT FROM UPDATE "], ["spaces", " "], ["comment ends", "*/ "], ["quotes", "innerHTML='\"+ "],
  ["constants", "ABC_"], ["role checks", "role '"], ["authorize names", "reauthorize"], ["authenticate names", "unauthenticate"], ["is_authorized names", "is_authorized"],
  ["permission calls", "checkAccess"], ["can calls", "user.can"], ["negations", "! not "],
  ["approval names", "approval_"], ["auto names", "auto-"], ["skip names", "dangerously-skip-"], ["deny names", "deny_"], ["disallow names", "disallowed "],
  ["sign-in names", "sign-in-"], ["login names", "login "], ["one-time names", "one-time_"], ["separators", "-_ "], ["withMac names", "withMac"],
  ["single-use names", "single-use "], ["single words", "single "], ["magic words", "magic ."], ["SQL literals", "SELECT \" "], ["joined selects", "\"select a "], ["joined updates", "\"update \" + "], ["f-string starts", "f\"{"],
  ["decision results", "allowed: "], ["decision values", "allowed=a"], ["budget names", "budget "], ["spend names", "max_spend"], ["cost names", "cost_"],
]) {
  test(`one 400 KB line of ${name} is scored in bounded time`, () => {
    const line = unit.repeat(Math.ceil(400_000 / unit.length));
    const start = performance.now();
    score(["src/list.ts"], 2, `+${line}`, `-${line}`, { near: [` ${line}`] });
    const ms = Math.round(performance.now() - start);
    assert.ok(ms < 2000, `took ${ms} ms`);
  });
}

// Each pattern gets as far as it can before the run starts.
test("the start of any pattern followed by one 400 KB run is scored in bounded time", () => {
  for (const start of ["allowed", "allowed:", "allowed: a", "allowed = a", "is_allowed = a.", "result[\"allowed\"]", "budget", "budget: a", "max_spend", "max_spend:", "max_spend: a", "cost_",
    ".get(", ".get(\"/x\"", ".get(\"/x\",", ".use(", ".use([", "router.use(a", "Depends(", "redirect(", "abort(", "res.status(", "res.status(401", "status_code", "role", "role ===", "!", "not", "session", "user is", "await", "await auth", "throw", "throw new", "raise", "headers", "authorize", "can_edit", "guard let", "req.user.id",
    "SELECT", "INSERT", "INSERT OR", "INSERT OR a", "INSERT OR REPLACE", "REPLACE", "UPDATE", "UPDATE a", "UPDATE a AS", "UPDATE a b SET", "UPDATE a b SET c", "UPDATE ONLY", "DELETE", "FROM", "\"select", "\"select a", "\"select *", "\"SELECT a\"", "\"update", "\"update \"", "\"update \" +", "\"update \" + t + \"", "\"update \" + t + \" set", "\"update \" + t + \" set a", "cfg[\"budget\"]", "budget_a", "printf", "format(",
    "verify", "verify =", "crypto", "crypto.", "crypto.sign", "sign", "a.innerHTML", "a.innerHTML =", "a.innerHTML = \"", "eval(", "shell", "shell =", "re.exec", "a = /", "sign in", "one-time", "approval", "*", "*/", "/*", "#a", "DROP", "rm"]) {
    for (const unit of [" ", "\t", "a", "a ", ". "]) {
      const began = performance.now();
      byLine(`+${start}${unit.repeat(400_000 / unit.length)}!\n+const { sign } = require("crypto");`);
      const ms = Math.round(performance.now() - began);
      assert.ok(ms < 2000, `${start} and ${JSON.stringify(unit)}: took ${ms} ms`);
    }
  }
});

test("a statement and the line that may continue it are read in bounded time when both are 400 KB long", () => {
  const long = (unit) => unit.repeat(Math.ceil(400_000 / unit.length));
  for (const [name, line, next] of [
    ["spaces after the literal", `SELECT "${long(" ")}x`, `f"${long("{")}`], ["quotes and spaces", `SELECT ${long("\" ")}`, `${long(" ")}x`],
    ["an f-string without a value", "SELECT a \"", `f"${long("a")}`], ["spaces before the f-string", "SELECT a \"", `${long(" ")}f`],
  ]) {
    const start = performance.now();
    byLine(`+${line}\n+${next}`);
    const ms = Math.round(performance.now() - start);
    assert.ok(ms < 2000, `${name}: took ${ms} ms`);
  }
});

test("the edit-time note is found in bounded time on one 400 KB line, and still names SQL built from values", () => {
  for (const unit of ["SELECT ", "INSERT UPDATE ", "a", "RE"]) {
    const start = performance.now();
    assert.equal(securityNote("write", { path: "src/a.js", content: unit.repeat(Math.ceil(400_000 / unit.length)) }), null, unit);
    const ms = Math.round(performance.now() - start);
    assert.ok(ms < 2000, `${unit}: took ${ms} ms`);
  }
  for (const content of ["q(`SELECT a FROM t WHERE x = ${id}`)", "q('DELETE FROM t WHERE x = ' + id)", "q('SELECT a FROM t WHERE x = ' +\n  id)", "cur.execute(\"UPDATE t SET a = %s\" % x)"]) {
    assert.match(securityNote("write", { path: "src/a.js", content }) ?? "", /adds `(SELECT|DELETE|UPDATE) … /, content);
  }
  assert.equal(securityNote("write", { path: "src/a.js", content: "q('SELECT a FROM t WHERE x = ?', [id])" }), null);
});
