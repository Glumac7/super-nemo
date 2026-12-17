import { parseArgs } from "node:util";
import { createContext } from "./context.mjs";
import { install } from "./install.mjs";
import { publish } from "./publish.mjs";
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

Common options:
  --profile <name>        use the OMP profile ~/.omp/profiles/<name>/agent
  --dry-run               install/uninstall: print the summary, write nothing; update: fetch and list new commits only
  --verbose               install/uninstall/update: also print every file, link and config key that changes
  -h, --help              show this help

Install options (non-interactive with --yes; unspecified values use current settings or suggested cloud models):
  --yes                   no questions (also update; uninstall: no confirmation)
  --reuse                 reuse recorded setup answers; only drift questions on a terminal without --yes
  --name <name>                       call it super-<name> (default: super-nemo)
  --impl <sel[:thinking]>             main model (modelRoles.default)
  --fast <sel[:thinking]|none>        cheap model for scout/sonic (modelRoles.nemo-fast); none = same as main
  --advisor <sel[:thinking]|off>      advisor for NORMAL work (modelRoles.advisor)
  --advisor-critical <sel[:thinking]> advisor for CRITICAL work (modelRoles.advisor-critical)
  --review <sel[:thinking]>           reviewer model (modelRoles.nemo-review)
  --final-review <sel[:thinking]|none> final reviewer (modelRoles.nemo-final-review); none = same as reviewers
  --approval <write|always-ask|yolo>  tools.approvalMode (fresh default yolo: commands run without asking)
  --eval-approval <allow|prompt>      eval runs without confirmation (fresh default allow); prompt asks first
  --keep-settings         install/update: keep all changed settings without drift questions; leave unmanaged eval unmanaged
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

Exit codes: 0 ok, 1 failed or aborted, 2 invalid usage or selector, 3 drift needs a decision.`;

const OPTIONS = {
  install: ["yes", "reuse", "name", "impl", "fast", "advisor", "advisor-critical", "review", "final-review", "approval", "eval-approval", "keep-settings", "overwrite-drift", "no-smoke", "dry-run", "verbose"],
  update: ["yes", "dry-run", "keep-settings", "overwrite-drift", "pull-only", "verbose"],
  uninstall: ["dry-run", "yes", "verbose"],
  status: [],
  verify: ["smoke"],
  publish: ["remote", "base", "title", "body-file", "no-pr"],
};
const STRINGS = new Set(["name", "impl", "fast", "advisor", "advisor-critical", "review", "final-review", "approval", "eval-approval", "profile", "remote", "base", "title", "body-file"]);

async function main(argv) {
  const command = argv[0];
  if (!command || command === "-h" || command === "--help" || command === "help") {
    console.log(USAGE);
    return 0;
  }
  if (!OPTIONS[command]) throw new SnError(`unknown command ${JSON.stringify(command)}\n\n${USAGE}`, 2);
  const names = [...OPTIONS[command], "profile", "help"];
  const options = Object.fromEntries(names.map((n) => [n, { type: STRINGS.has(n) ? "string" : "boolean" }]));
  options.help.short = "h";
  let values;
  try {
    ({ values } = parseArgs({ args: argv.slice(1), options, strict: true, allowPositionals: false }));
  } catch (err) {
    throw new SnError(`${err.message}\n\n${USAGE}`, 2);
  }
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
