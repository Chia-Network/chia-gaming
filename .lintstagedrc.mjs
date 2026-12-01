// Pre-commit checks on staged files only (run by .husky/pre-commit).
// CI runs the same tools over the whole tree; this just catches problems
// before they reach a PR. Typechecking needs built WASM and game artifacts,
// so it stays in CI.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';

const quote = (files) => files.map((file) => JSON.stringify(file)).join(' ');

// The wasm crate is standalone and still on edition 2018; the root and
// bencodex crates are edition 2021. lint-staged passes absolute paths and runs
// from the repo root, so match on the repo-relative path.
const rustfmt = (files) => {
  const isWasm = (file) => relative(process.cwd(), file).startsWith('wasm/');
  const wasm = files.filter(isWasm);
  const root = files.filter((file) => !isWasm(file));
  return [
    ...(root.length ? [`rustfmt --edition 2021 ${quote(root)}`] : []),
    ...(wasm.length ? [`rustfmt --edition 2018 ${quote(wasm)}`] : []),
  ];
};

// The build compiles Rue through a Cargo dependency, so a stale `rue` CLI goes
// unnoticed until `rue fmt` rejects newer syntax with a misleading "syntax
// errors" message. Check it against the version Rue.toml pins (as CI does).
const ruefmt = (files) => {
  const pinned = readFileSync('Rue.toml', 'utf8').match(/^version = "(.+)"$/m)?.[1];
  let installed;
  try {
    installed = execFileSync('cargo', ['install', '--list'], { encoding: 'utf8' }).match(
      /^rue-cli v(\S+):$/m,
    )?.[1];
  } catch {
    // cargo unavailable; let `rue fmt` report on its own.
  }
  if (pinned && installed && installed !== pinned) {
    throw new Error(
      `rue-cli ${installed} is installed but Rue.toml pins ${pinned}. ` +
        `Run: cargo install rue-cli --version '=${pinned}' --locked`,
    );
  }
  return `rue fmt ${quote(files)}`;
};

// CI runs ShellCheck on every script (pnpm run lint:sh). Locally it's optional:
// skip with a note when it isn't installed rather than block the commit.
let warnedNoShellcheck = false;
const shellcheck = (files) => {
  try {
    execFileSync('shellcheck', ['--version'], { stdio: 'ignore' });
  } catch {
    if (!warnedNoShellcheck) {
      process.stderr.write(
        'shellcheck not installed; skipping (CI still checks). brew install shellcheck\n',
      );
      warnedNoShellcheck = true;
    }
    return [];
  }
  return `shellcheck -x ${quote(files)}`;
};

export default {
  // Lint first so fixes are formatted afterwards. Keep these in one entry:
  // lint-staged runs separate globs concurrently, which would race on a file.
  '*.{js,mjs,cjs,ts,tsx}': ['eslint --fix --max-warnings 0 --no-warn-ignored', 'prettier --write'],
  '*.{json,css,html,yml,yaml}': 'prettier --write',
  '*.rs': rustfmt,
  '*.rue': ruefmt,
  '*.sh': shellcheck,
};
