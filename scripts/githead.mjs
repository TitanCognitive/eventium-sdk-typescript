#!/usr/bin/env node
// Stamp (or clear) `gitHead` in package.json around a publish.
//
// WHY THIS EXISTS. npm is supposed to add `gitHead` itself, and for this package it
// silently did not: `@npmcli/package-json/lib/normalize.js` resolves `.git/HEAD` as a
// FILE PATH and swallows any failure with a literal `// do nothing`. It never shells out
// to git. In a LINKED WORKTREE `.git` is a pointer file, so that path cannot resolve and
// the field is dropped with no diagnostic -- npm cannot tell a non-git directory from a
// worktree and calls both "no git information". Measured: published `@eventium/sdk`
// 0.1.4 and `@eventium/cli` 0.3.2/0.3.3 all have `gitHead` ABSENT, while
// `express@4.21.2`, published from a normal clone, carries it. So the artifacts were
// published with no way for anyone to tie the bytes to a commit.
//
// WHY A PUBLISH-TIME STAMP RATHER THAN A COMMITTED FIELD. A committed `gitHead` is
// correct for exactly one commit and silently wrong for every commit after it. The
// normalizer's guard is `if (steps.includes('gitHead') && !data.gitHead)`, i.e. npm only
// computes the field when it is ABSENT -- so writing it immediately before publish is
// honoured, and recomputing it every publish makes it correct per artifact by
// construction. `git rev-parse HEAD` works fine in a linked worktree, which is the whole
// reason this works where npm's own reader does not.
//
// WHY NOT just publish from a fresh clone. That also works, and was the first remedy
// considered. It was rejected because publishing from a worktree is deliberate here: it
// avoids checking out over another session's dirty tree in a repository with many live
// worktrees. A fix that forces you to give up a good practice is worse than one that does
// not.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const mode = process.argv[2];
if (mode !== 'stamp' && mode !== 'clear') {
  console.error('usage: githead.mjs stamp|clear');
  process.exit(2);
}

const path = new URL('../package.json', import.meta.url);
const raw = readFileSync(path, 'utf8');
const pkg = JSON.parse(raw);
// preserve the file's own trailing newline convention
const trailing = raw.endsWith('\n') ? '\n' : '';

if (mode === 'clear') {
  if ('gitHead' in pkg) {
    delete pkg.gitHead;
    writeFileSync(path, JSON.stringify(pkg, null, 2) + trailing);
    console.log('githead: cleared from package.json');
  } else {
    console.log('githead: nothing to clear');
  }
  process.exit(0);
}

let head;
try {
  head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
} catch (err) {
  // FAIL CLOSED. Publishing an artifact nobody can tie to a commit is the defect this
  // script exists to prevent, so a missing commit is a refusal rather than a warning.
  console.error('githead: FAILED to read git HEAD, refusing to publish without provenance');
  console.error(String(err && err.message ? err.message : err));
  process.exit(1);
}
if (!/^[0-9a-f]{40}$/.test(head)) {
  console.error(`githead: refusing to stamp a value that is not a 40-char sha: ${head}`);
  process.exit(1);
}
pkg.gitHead = head;
writeFileSync(path, JSON.stringify(pkg, null, 2) + trailing);
console.log(`githead: stamped ${head}`);
