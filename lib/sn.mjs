import { parseArgs } from "node:util";
import { createContext } from "./context.mjs";
import { install } from "./install.mjs";
import { publish } from "./publish.mjs";
import { routine } from "./routine.mjs";
import { status } from "./status.mjs";
import { uninstall } from "./uninstall.mjs";
import { update } from "./update.mjs";
import { tilde } from "./ui.mjs";
import { SnError } from "./util.mjs";
import { verify } from "./verify.mjs";

const USAGE = `Usage: ./sn <command> [options]

Commands:
  install     link SUPER-NEMO into OMP and set up its model roles (asks a few questions)
  update      fast-forward this checkout from its remote and re-apply your recorded answers
  uninstall   remove everything install added and restore your previous settings
  status      show whether it is installed, the chosen models, changes since install and broken links
  verify      check the installation; --smoke also runs a live test (light + normal smoke evals)
  publish     push the current feature branch and open a draft PR (run it inside the repository)
  routine     scheduled maintenance runs in their own worktree: add, list, run, remove (macOS)

Common options:
  --profile <name>        use the OMP profile ~/.omp/profiles/<name>/agent
  --dry-run               install/uninstall: print the summary, write nothing; update: fetch and list new commits only
  --verbose               install/uninstall/update: also print every file, link and config key that changes
  -h, --help              show this help

Install options (non-interactive with --yes; unspecified values use current settings or suggested cloud models):
  --yes                   no questions (uninstall: no confirmation). update: also keeps settings you changed;
                          install: stops with exit 3 when you changed settings
  --reuse                 reuse recorded setup answers; only drift questions on a terminal without --yes
  --name <name>                       call it super-<name> (default: super-nemo)
  --impl <sel[:thinking]>             main model (modelRoles.default)
  --fast <sel[:thinking]|none>        cheap model for scout/sonic (modelRoles.nemo-fast); none = same as main
  --advisor <sel[:thinking]|off>      advisor for agents you switch one on for (modelRoles.advisor); off = no advisor
  --advisor-critical <sel[:thinking]> advisor for CRITICAL work (modelRoles.advisor-critical)
  --review <sel[:thinking]>           reviewer model (modelRoles.nemo-review)
  --final-review <sel[:thinking]|none> final reviewer (modelRoles.nemo-final-review); none = same as reviewers
  --approval <write|always-ask|yolo>  tools.approvalMode (fresh default yolo: commands run without asking)
  --eval-approval <allow|prompt>      eval runs without confirmation (fresh default allow); prompt asks first
  --keep-settings         install/update: keep all changed settings without drift questions; leave unmanaged eval unmanaged
                          (update --yes does this already). A model you pass with a flag is still set
  --overwrite-drift       install/update: replace changed settings; cannot combine with --keep-settings
  --no-smoke              skip the live test after install (runs by default with --yes)
  --pull-only             update: only fast-forward the checkout, do not re-apply

Publish options (sn publish pushes HEAD to refs/heads/<current branch>, never force or tags, and refuses
detached HEAD, main, master, the remote's default branch and the base):
  --remote <name>         remote to push to (default origin); it needs exactly one push URL
  --base <branch>         PR base branch (default: the remote's default branch)
  --title <title>         draft PR title
  --body-file <file>      draft PR body
  --no-pr                 push only. The draft PR also needs a GitHub push URL and gh on PATH; otherwise
                          sn publish says why it skipped the PR step

Routine commands (each run makes at most one small reviewed change; not a sandbox, see the README):
  routine add <name>      set up a routine (available: dead-code) or update its settings; shows what it may do and asks
    --repo <dir>            repository to work on (default: the current one)
    --base <branch>         branch to start from (default: origin's default branch, else the current branch)
    --weekly                run every week; without it only sn routine run starts it
    --no-publish            never push; leave changes on a local branch
    --max-cost <usd>        cost cap per run (default 20)
    --max-time <duration>   time cap per run, like 90m (default 2h, at most 24h)
    --yes                   approve without the question
  routine list            show every routine with its schedule and last result
  routine run <id>        run it now; --no-publish keeps this run local
  routine remove <id>     stop the schedule and delete the routine; keeps its result branches

Exit codes: 0 ok, 1 failed or aborted, 2 invalid usage or selector, 3 drift needs a decision.`;

const OPTIONS = {
  // keep-keys and replace-keys are internal: update passes on the answers it already got.
  install: ["yes", "reuse", "name", "impl", "fast", "advisor", "advisor-critical", "review", "final-review", "approval", "eval-approval", "keep-settings", "overwrite-drift", "keep-keys", "replace-keys", "no-smoke", "dry-run", "verbose"],
  update: ["yes", "dry-run", "keep-settings", "overwrite-drift", "pull-only", "verbose"],
  uninstall: ["dry-run", "yes", "verbose"],
  status: [],
  verify: ["smoke"],
  publish: ["remote", "base", "title", "body-file", "no-pr"],
};
const ROUTINE = {
  add: { target: "name", options: ["repo", "base", "weekly", "no-publish", "max-cost", "max-time", "yes"] },
  list: { options: [] },
  run: { target: "id", options: ["no-publish"] },
  remove: { target: "id", options: [] },
};
const STRINGS = new Set(["name", "impl", "fast", "advisor", "advisor-critical", "review", "final-review", "approval", "eval-approval", "profile", "remote", "base", "title", "body-file", "repo", "max-cost", "max-time", "keep-keys", "replace-keys"]);

const usageError = (message) => new SnError(`${message}\n\n${USAGE}`, 2);

function parse(args, names, allowPositionals = false) {
  const options = Object.fromEntries([...names, "help"].map((n) => [n, { type: STRINGS.has(n) ? "string" : "boolean" }]));
  options.help.short = "h";
  try {
    return parseArgs({ args, options, strict: true, allowPositionals });
  } catch (err) {
    throw usageError(err.message);
  }
}

function routineCommand([command, ...args]) {
  if (!command || command === "-h" || command === "--help") {
    console.log(USAGE);
    return 0;
  }
  if (!Object.hasOwn(ROUTINE, command)) throw usageError(`unknown routine command ${JSON.stringify(command)}`);
  const { target, options } = ROUTINE[command];
  const { values, positionals } = parse(args, options, true);
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (positionals.length !== (target ? 1 : 0)) throw usageError(`sn routine ${command} takes ${target ? `exactly one <${target}>` : "no arguments"}`);
  return routine(createContext(), command, positionals[0], values);
}

async function main(argv) {
  const command = argv[0];
  if (!command || command === "-h" || command === "--help" || command === "help") {
    console.log(USAGE);
    return 0;
  }
  if (command === "routine") return routineCommand(argv.slice(1));
  if (!OPTIONS[command]) throw usageError(`unknown command ${JSON.stringify(command)}`);
  const { values } = parse(argv.slice(1), [...OPTIONS[command], "profile"]);
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (command === "publish") return publish(values);
  const ctx = createContext({ profile: values.profile });
  if (command === "install") return install(ctx, values);
  if (command === "uninstall") return uninstall(ctx, values);
  if (command === "update") return update(ctx, values);
  if (command === "status") return status(ctx);
  return (await verify(ctx, { smoke: values.smoke })) ? 0 : 1;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    if (!(err instanceof SnError)) throw err;
    console.error(tilde(err.message));
    process.exitCode = err.exitCode;
  },
);
