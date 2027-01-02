// Which paths and changed lines make a change security-sensitive (the gate's CRITICAL floor).
// Missing a sensitive change is worse than a false alarm, so an exemption needs positive evidence that the match is
// innocent (a stylesheet, a UI card, a regex receiver, a static string); anything unclear still counts.
// Lines come from diffs of any size, so every pattern here must stay linear in the line length.

// ---------------------------------------------------------------- paths

// Lowercase words of a path: "SessionFeedCard.swift" -> session feed card swift; "OAuthClient" -> o auth client.
const wordsOf = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

// Anywhere in a path, in any case, once the innocent words that contain them are taken out.
const SENSITIVE = /auth|login|passw|secret|credential|crypt|permission|rbac|payment|billing|checkout|stripe|webhook|jwt|saml|admin|migrat|security|sanitiz|dockerfile|terraform/i;
const INNOCENT = /[Aa]uthor(?!i[sz]|it)|[Tt]okeni[sz](?=[aei])|[Bb]adminton|[Dd]ialog(?=In)|(Blog|(?<![A-Za-z])blog)(?=In)/g;
// Names that stand for ordinary things as often as for secrets (a training session, a design token, an upload icon).
const AMBIGUOUS = /session|token|upload/i;
// Matched per word: names that are part of ordinary words, acl and sso among them (oracle, lasso).
const SENSITIVE_WORD = /^logon|^sign(in|on)|(?<!de|as|re|con)sign(in|on)(?!put|fo|g)|passcode|^acl(?!ose)|acls?$|payout|jwks|^sso|(?<!la|pre|pica)sso$|okta|sanitis|csrf|^cors$|keychain|^gates?$|guards?$|^polic(y|ies)$|sandbox|allowlist|denylist|^deny$|apikey|privatekey|accesscontrol/;
// The same acronyms in capitals, with a plural or version that word splitting tears off (ACLsHandler, SSOv2).
const SENSITIVE_ACRONYM = /(?<![A-Z])(ACL|SSO)([sS]|v\d+)?(?![a-z]|[A-Z](?![a-z]))/;
// Sensitive names that camelCase or separators split into ordinary words (SignInForm, log-in, access_control).
const SENSITIVE_PAIR = /\b(sign (in|on)|log in|pass word|web hooks?|check out|(allow|deny) list|access control|(api|private) keys?)\b/;
const SENSITIVE_LOCATION = /\.sql$|(^|\/)\.github\/workflows\/|\.tf(vars)?$/i;
const STYLE = /\.(css|scss|sass|less|svg)$/i;
const UI_COMPONENT = /\.(tsx|jsx|vue|svelte|astro|swift|kt|dart)$/i;
const DISPLAY_WORD = /^(cards?|icons?|badges?|avatars?|rows?|cells?|tiles?|chips?|decks?|feeds?|bios?|skeletons?|spinners?|thumbnails?|sparklines?|charts?)$/;

export function sensitivePath(p) {
  if (SENSITIVE_LOCATION.test(p)) return true;
  if (STYLE.test(p)) return false;
  const all = wordsOf(p);
  const rest = p.replace(INNOCENT, "-");
  if (SENSITIVE.test(rest) || SENSITIVE_ACRONYM.test(p) || all.some((w) => SENSITIVE_WORD.test(w)) || SENSITIVE_PAIR.test(all.join(" "))) return true;
  // An ambiguous name is innocent only when the file itself is a named display component.
  return AMBIGUOUS.test(rest) && !(UI_COMPONENT.test(p) && wordsOf(p.split("/").at(-1)).some((w) => DISPLAY_WORD.test(w)));
}

// ---------------------------------------------------------------- changed lines

// Whole-line comments. The language is not known here, so a line that may be code is not a comment: code after a closed
// block comment; "* name(…): T {" (a generator method) and "* name(…)" alone (a product over several lines);
// preprocessor lines; "#{…}" and "#(…)"; JS private members such as "#key = …", "#key?: T = …" and "#run<T>(…)". So
// "#TODO: a = b" counts too. A line starting with // always is a comment, also where // divides (Python).
const STAR_CODE = String.raw`\s*[\w$#[\]."']+\s*(?:<[^(]*>\s*)?\(.*\)([^()]*\{|[\s;,]*$)`;
const HASH_CODE = String.raw`[!{([]|(include|define|import|if|elif|undef|pragma)\b|[\w$]+(\s*[(=;<]|[?!]?\s*:[^=]*=)`;
const COMMENT = new RegExp(String.raw`^\s*(\/\/|(?:\/\*|\*(?=\s|$)(?!${STAR_CODE}))(?!.*\*\/\s*\S)|\*\/\s*$|#(?!${HASH_CODE}))`);
// `.exec(` on a regular expression needs evidence: a literal, a receiver whose name says regex, or one assigned a regex here.
const REGEX_NAME = /^(re|rx|\w*(_re|_rx|[a-z0-9]R[ex]|[rR]egex|[rR]eg[eE]xp|[pP]attern|[mM]atcher)|(\w*_)?R[EX]|\w*(REGEX|REGEXP|PATTERN|MATCHER))$/;
const REGEX_ASSIGNED = /\b(\w+)\s*(?::\s*\w+\s*)?=\s*(?:\/(?![/*])|new\s+RegExp\()/g;
const regexNames = (text) => new Set([...text.matchAll(REGEX_ASSIGNED)].map((m) => m[1]));
export function withoutRegexExec(text, names = regexNames(text)) {
  return text.replace(/(\/[dgimsuvy]*|\b[A-Za-z_]\w*)\s*\.exec\(/g, (all, receiver) =>
    (receiver.startsWith("/") || REGEX_NAME.test(receiver) || names.has(receiver) ? `${receiver}.match(` : all));
}

const RISKY = /\beval\((?!\s*\))|\bnew Function\(|\bexec(Sync|File|FileSync)?\(|\bexec\.Command(Context)?\(|subprocess|child_process|os\.system|shell\s*[=:]\s*true|dangerouslySetInnerHTML|pickle\.loads?|yaml\.load\(|\brm\s+-rf|DROP\s+TABLE|DELETE\s+FROM|TRUNCATE\s+TABLE|\bfs\.(rm|unlink)|os\.(remove|unlink)|shutil\.rmtree|chmod|setuid/i;
// Cryptography and verification: removing one is as sensitive as adding one.
const CRYPTO = /jwt|bcrypt|scrypt|argon2|pbkdf2|(?<!wit)hmac|compare_digest|timingSafeEqual|randomBytes|create(Cipher|Decipher|Sign|Verify|PublicKey|PrivateKey)|subtle\.|X509|rejectUnauthorized|InsecureSkipVerify|verify\s*=\s*False/i;
// Direct calls of the crypto API (Node, Web, Go, Java, PyCryptodome) that sign, encrypt, agree on or make keys. A digest
// (createHash) and randomUUID are not among them; see DIGEST.
const CRYPTO_API = new RegExp([
  String.raw`(public|private)(En|De)crypt|generateKeyPair|(create|get)(ECDH|DiffieHellman)|diffieHellman|\bhkdf|createSecretKey|getRandomValues|randomFill`,
  String.raw`crypto\??\.(sign|verify|generateKey|generatePrime|randomInt|encapsulate|decapsulate|webcrypto)`,
  String.raw`\bcrypto\/(?!sha\d|md5)[a-z]|javax\.crypto|\bcrypto\.(Cipher|PublicKey|Signature|Protocol|Random)\b`,
].join("|"), "i");
// The names among them that only mean cryptography when they are imported from crypto.
const CRYPTO_IMPORT = /["'](node:)?crypto["']/;
const CRYPTO_NAME = /\b(sign|verify|generateKey(Sync)?|randomInt)\b\s*([(,}]|as\b|$)/;
// innerHTML is safe only when cleared or set to one literal without interpolation.
const INNER_HTML = /\.(inner|outer)HTML\s*(\+|\|\||&&|\?\?)?=(?!=)(?!\s*(""|''|``|"[^"]*"|'[^']*'|`[^`$]*`)\s*(;|$))|insertAdjacentHTML\(/;
// SQL statements (not an HTML <select> or the English "update") built from values instead of placeholders, with the
// forms of the dialects: INSERT OR IGNORE INTO, REPLACE INTO, UPDATE ONLY t SET, UPDATE t AS u SET u.a =.
const SELECT = /(?<!<\/?)\bSELECT\b/i;
const SQL_MODIFIER = String.raw`((OR\s+\w{1,10}|ONLY|IGNORE|LOW_PRIORITY|HIGH_PRIORITY|DELAYED)\s+){0,3}`;
const SQL_WRITE = new RegExp([
  String.raw`\b(INSERT|REPLACE)\s+${SQL_MODIFIER}INTO\b|\bDELETE\s+FROM\b`,
  String.raw`\bUPDATE\s+${SQL_MODIFIER}\S+\s+(SET\b|(AS\s+)?\w+\s+SET\s+[^\s=]{1,80}\s*=)`,
].join("|"), "i");
const SQL_UPPER = /(?<!<)\b(SELECT|INSERT|UPDATE)\b/;
// A literal that opens with "select " may be English ("select a file"), so it counts only with a value on the same line.
const SELECT_OPENS = /["'`]\s*select\s/;
// Concatenated, it must also look like SQL: "select *" or a first column with a comma; "update " + t + " set a =".
const SQL_JOINED = /["'`]\s*select\s+(\*|[\w.()*]{1,80}\s*,)|["'`]\s*update\s+["'`]\s*\+.{1,80}\+\s*["'`]\s*set\s+([\w.]{1,80}\s*=|["'`])/;
const SQL_KEYWORD = /\b(SELECT|INSERT|REPLACE|UPDATE|DELETE)\b/i;
// %s in the place of a table name is no placeholder: no driver binds one there.
const INTERPOLATED = /\$[a-z_{]|#\{|\\\(|\b(f|fr|rf)["']|\bformat(ted)?\(|printf\w?\s*\(|\b(FROM|INTO|JOIN|UPDATE)\s+%s/i;
const CONCATENATED = /["'`]\s*([+%]\s*[\w(]|\.format(ted)?\()/i;
// An f-string on the next line that continues a statement whose own literal just ended.
const CONTINUED = /^\s*(f|fr|rf)["'].*\{/i;
// The closing quotes of a multi-line string, followed by values for it.
const CLOSED_FORMAT = /^\s*("""|''')\s*(%\s*[\w(]|\.format(ted)?\()/i;
const OPEN_FORMAT = /(printf\w?|\bformat)\s*\([^()]*$/i;
// A plain digest is a cache key or checksum unless the change also handles something secret.
const DIGEST = /hashlib|createHash|\bcrypto\b(?!\.randomUUID)|\bmd5\(|\bsha(1|256|512)\(/i;
const SECRET_WORD = /passw|secret|token|signature|credential|api_?key|private_?key/i;
// Access decisions, wherever they live: adding, changing or removing one is sensitive. Sending a bearer header is not one; reading it is.
const CURRENT_USER = String.raw`\b(session\??\.user(_?id\b|\??\.\w{1,20})|current_?user\b|(req|request|ctx|context|locals)\??\.(user|auth|session)(\??\.\w{1,20}){1,2})`;
// A type between a name and the value it gets: "max_spend: Optional[float] = 3", "budget: number | null = null".
const TYPE = String.raw`(:\s*[a-z_][\w.[\]<>|? ]{0,60})?`;
const ACCESS = new RegExp([
  String.raw`\bis_?admin\b|has_?(permission|role)|require_?(auth|login|admin|role|permission)|login_required`,
  String.raw`(is|un|pre|post|re|\b)_?authori[sz]e\w{0,40}\s*\(|(is|un|re|\b)_?authenticate\w{0,40}\s*\(|\bis_?(authenticated|authori[sz]ed|logged_?in)\b`,
  String.raw`(check|assert|ensure|verify|enforce)_?(permission|access|role|owner|auth|login|admin|can(?!cel|didate|vas|on))\w{0,40}\s*\(`,
  String.raw`(!\s*|\bnot\s+)(req|request|ctx|context|locals)\??\.(user|auth|session(\??\.(user(_?id)?|uid))?)\b(?!\w|\??\.)|\b(user|account|actor|ability|principal)\??\.(can|cannot)\w{0,40}\s*\(`,
  String.raw`(!\s*|\bnot\s+|\bguard\s+let\s+)(session|user|current_?user)\b(?!\w|\(|\??\.(?!user\b))|\b(session|user|current_?user)\s*([!=]==?\s*(null|undefined)|is\s+None)\b`,
  String.raw`\bawait\s+auth\(|\b(get_?server_?session|get_?current_?user|currentUser|forbidden)\s*\(|\bDepends\(\s*\w{0,30}(current|auth|admin|permission)|\bredirect\(\s*["'${"`"}]\/(login|sign-?in)`,
  String.raw`\b(res|resp|reply|response|ctx|context|c)\.(status|sendStatus|code)\(\s*40[13]\b|\bstatus(_?code)?["']?\s*:\s*40[13]\b|\bstatus_code\s*=\s*40[13]\b|\b(abort|HTTPException|HttpResponse(Forbidden)?)\(\s*40[13]\b`,
  String.raw`\brole.{0,40}["'](super_?)?(admin|superuser|owner|moderator)["']|["'](super_?)?(admin|superuser)["']\s*[!=]==?`,
  // Ownership and roles: something compared with the user of the session or request, or with a role constant.
  String.raw`[!=]==?\s*${CURRENT_USER}|${CURRENT_USER}\s*[!=]==?|\brole\s*[!=]==?\s*[\w.]{0,40}\b(admin|superuser|owner|moderator)\b`,
  String.raw`\bcan_?(edit|access|view|delete|read|write|manage|create|update|publish|approve|modify)\w{0,30}\s*\(|[@[](authori[sz]e|secured)\b|:(authenticate|authori[sz]e)_\w`,
  String.raw`(forbidden|unauthori[sz]ed|access_?denied|permission_?denied)_?(exception|error)\b|\b(raise|throw)\s+(new\s+)?(forbidden|unauthori[sz]ed|permission_?denied)\b`,
  // The result of a decision: userAllowed = false, result["allowed"] = len(x) > 2, "permitted": x.role == y, denied: !ok;
  // not a type (allowed: boolean) or a swallowed error.
  String.raw`((?<!sw|\bh|\bsh)allowed|permitted|denied)["']?\]?\s*${TYPE}(:?=(?![=>])|:)\s*((true|false|not)\b|!|[^\s,;={}<>!][^,;={}<>!]{0,80}([!=]==?|(?<!-)[<>]=?\s))`,
  // Middleware: router.use(auth), router.get("/x", auth, handler), withAuth(handler).
  String.raw`\bwith_?(auth(?!or)|permission|role|admin)\w{0,30}\s*\(|\.use\(\s*[\w.]{0,30}(auth(?!or)|admin|login)`,
  String.raw`\.(get|post|put|patch|delete|all|use)\(\s*["'\x60][^"'\x60]{0,120}["'\x60]\s*,\s*(?:\[\s*)?[\w.]{0,30}(auth(?!or)|admin|login)\w{0,30}\s*[,)(\]]`,
  String.raw`csrf|httpOnly|same_?site["']?\s*[:=]|set-cookie|verify_?(signature|token|password)|Access-Control-Allow`,
  String.raw`headers?(\.get\(|\[|\.)\s*["']?authorization(?!["']?\]\s*=[^=])`,
].join("|"), "i");
// What may be spent: a maximum spend or budget being set, a budget being changed, a cap or limit on either or on cost.
// Also inside longer names (dailySpendCap, remaining_budget, spend_limit_usd). Not a chart's maxCost or a cost capture.
const SPENDING_LIMIT = new RegExp([
  String.raw`max_?(spend|budget)\w{0,10}["']?\]?\s*(${TYPE}:?=(?![=>])|:\s*\d)`,
  String.raw`budget(["']?\]?\s*${TYPE}:?|\w{0,20}["']?\]?\s*[-+])=(?![=>])`,
  String.raw`(?<!su)(spend(ing)?|budget|cost)_?(cap(?!tur|ab|ac|tion|it)|limit(?!less))`,
].join("|"), "i");
// One-use sign-in: loginUrl, magic_link, "one-time code" (not "design in code" or "redesign in code"). Whoever holds it
// is signed in, and the code that makes or passes it on often calls it just `url` or `code`; so a comment or an
// unchanged line nearby that names it counts as well.
const SIGN_IN_GRANT = /((?<!\bde|\brede|\bas)sign[\s_-]?in|log[_-]?in|magic|passwordless|(one|single)[\s_-]?(time|use))[\s._-]?(link|url|code|password|passcode|token)/i;
// What an agent may do without asking: approval settings and the rules for its tools and commands. Not a permission
// model, a YOLOv8 network, embryology, an allowed tooltip or a listener.
const AGENT_PERMISSIONS = new RegExp([
  String.raw`(approval|permissions?)[\s._-]?mode(?!ls?\b)|tools?[\s._-]?approval|auto[\s._-]?approv|yolo(?!g[iy]|v?\d)`,
  String.raw`(skip|bypass)[\s._-]?permission|(allow(ed)?|deny|denied)[\s._-]?(rule|pattern|list(?!en)|tool(?!tip))`,
].join("|"), "i");

// The SQL statement a line builds from values, as "SELECT … ${", or null. next, prev: the lines around it, where a
// concatenation goes on or a formatting call starts.
export function sqlFromValues(line, next = "", prev = "") {
  const select = SELECT.exec(line);
  if (!(select && /\bFROM\b/i.test(line.slice(select.index))) && !SQL_WRITE.test(line) && !SQL_UPPER.test(line)
    && !(SELECT_OPENS.test(line) && INTERPOLATED.test(line)) && !(SQL_JOINED.test(line) && CONCATENATED.test(line))) return null;
  const statement = SQL_KEYWORD.exec(line);
  const rest = line.slice(statement.index);
  const joined = CONCATENATED.exec(`${rest}\n${next.trimStart().slice(0, 40)}`);
  const value = INTERPOLATED.exec(line) ?? (joined && joined.index < rest.length ? joined : null)
    ?? CLOSED_FORMAT.exec(next) ?? (/["']\s*$/.test(line) ? CONTINUED.exec(next) : null) ?? OPEN_FORMAT.exec(prev.slice(-80));
  return value && `${statement[0]} … ${value[0].replace(/\s+/g, " ")}`;
}

// Base64 integrity values of lockfiles (npm sha512-…, go.sum h1:…): random letters that contain "jwt" by chance.
const INTEGRITY = /\b(?:sha(?:1|256|384|512)-|h1:)[A-Za-z0-9+/]{27,86}={0,2}/g;

// JavaScript also ends a line, and with it a comment, at these characters.
const LINE_END = /[\r\u2028\u2029]/;
const split = (l) => l.replace(/\r$/, "").split(LINE_END).map((part, i) => (i ? l[0] + part : part));
const code = (lines) => lines.flatMap(split).filter((l) => !COMMENT.test(l.replace(/^[+-]/, ""))).map((l) => l.replace(INTEGRITY, ""));

// Why the changed lines (diff lines with their +/- sign) are sensitive: one reason per kind, naming what matched.
// near: unchanged lines around them, searched only for one-use sign-in.
export function sensitiveLines(added, removed, near = []) {
  const plus = code(added);
  const both = [...plus, ...code(removed)];
  const out = [];
  const check = (label, lines, find) => {
    for (let i = 0; i < lines.length; i++) {
      const found = find(lines[i], lines[i + 1], lines[i - 1]);
      if (found) return void out.push(`${label} \`${(typeof found === "string" ? found : found[0]).trim().slice(0, 60)}\``);
    }
  };
  const names = regexNames(plus.join("\n"));
  check("risky construct", plus, (l) => RISKY.exec(withoutRegexExec(l, names)));
  const imported = both.some((l) => CRYPTO_IMPORT.test(l)) || near.some((l) => CRYPTO_IMPORT.test(l));
  check("cryptography or verification", both, (l) => CRYPTO.exec(l) ?? CRYPTO_API.exec(l) ?? (imported ? CRYPTO_NAME.exec(l) : null));
  check("dynamic HTML", plus, (l) => INNER_HTML.exec(l));
  check("SQL built from values", plus, (l, next, prev) => sqlFromValues(l, next?.slice(1), prev));
  if (plus.some((l) => SECRET_WORD.test(l))) check("digest near secrets", plus, (l) => DIGEST.exec(l));
  check("access control", both, (l) => ACCESS.exec(l));
  check("agent permissions", both, (l) => AGENT_PERMISSIONS.exec(l));
  check("spending limit", both, (l) => SPENDING_LIMIT.exec(l));
  check("one-use sign-in", [...added, ...removed, ...near], (l) => SIGN_IN_GRANT.exec(l));
  return out;
}
