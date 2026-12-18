'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const fixture = path.resolve(__dirname, '../fixtures/release');
const bash = fs.existsSync('/bin/bash') ? '/bin/bash' : 'bash';
const log = 'docs/CHANGELOG.md';
const oldFile = 'slickdeals-plus-v1.0.0.js';
const newFile = 'slickdeals-plus-v1.1.0.js';
const date = '2026-01-02';
const original = fs.readFileSync(path.join(fixture, log), 'utf8');
const preamble = original.slice(0, original.indexOf('### Added'));
const previous = original.slice(original.indexOf('## [1.0.0]'));
const notes = original.slice(preamble.length, original.indexOf('---\n\n## [1.0.0]'));
const legacy = original.slice(0, original.indexOf('## [Unreleased]')) + previous;
const empty = preamble + '---\n\n' + previous;
const title = '## [1.1.0] - ' + date + '\n\n';
const stub = '<one-line summary>\n\n### Added\n- TODO\n\n';
const promoted = preamble + '---\n\n' + title + notes + '---\n\n' + previous;

function withRepo(changelog, test) {
    const dir = fs.mkdtempSync(path.join(process.env.SDP_TEST_TMP, 'release-'));
    const env = {
        PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH,
        TMPDIR: dir,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        RELEASE_DATE: date,
    };
    const file = name => path.join(dir, name);
    const read = name => fs.readFileSync(file(name), 'utf8');
    const write = (name, text) => fs.writeFileSync(file(name), text);
    function run(command, args, status = 0) {
        const result = spawnSync(command, args, { cwd: dir, env, encoding: 'utf8' });
        assert.ifError(result.error);
        assert.equal(result.status, status, result.stdout + result.stderr);
        return result.stdout + result.stderr;
    }
    const git = (...args) => run('git', args);
    const prep = (status, ...args) => run(bash, ['release.sh', 'prep', '1.1.0', ...args], status);

    // Include untracked files and any leaked temp files, but ignore Git's internal caches.
    function snapshot() {
        const hashes = {};
        function visit(relative) {
            for (const entry of fs.readdirSync(file(relative), { withFileTypes: true })) {
                if (entry.name === '.git') continue;
                const name = path.join(relative, entry.name);
                if (entry.isDirectory()) visit(name);
                else hashes[name] = createHash('sha256').update(fs.readFileSync(file(name))).digest('hex');
            }
        }
        visit('');
        return { index: git('ls-files', '--stage'), hashes };
    }

    try {
        fs.cpSync(fixture, dir, { recursive: true });
        fs.copyFileSync(path.resolve(__dirname, '../../release.sh'), file('release.sh'));
        fs.mkdirSync(file('archived files'));
        write(log, changelog);
        git('init', '-b', 'main');
        git('add', '.');
        git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
            '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture');
        test({ env, file, read, write, run, git, prep, snapshot });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

withRepo(original, ({ read, prep, git }) => {
    const old = read(oldFile);
    assert.match(prep(0), /date 2026-01-02/);
    assert.equal(read(log), promoted);
    assert.equal(read('archived files/' + oldFile), old);
    assert.match(read(newFile), /@name\s+Slickdeals\+ v1\.1\.0/);
    assert.match(read(newFile), /@version\s+1\.1\.0/);
    assert.match(read(newFile), /const VERSION = '1\.1\.0'/);
    assert.match(read(newFile), /CHANGELOG v1\.1\.0:\n \* - \[TODO\] describe changes/);
    assert.ok(read('README.md').includes(newFile));
    assert.ok(read('CLAUDE.md').includes(newFile));
    assert.equal(git('ls-files', '--others'), newFile + '\n');
});

// A heading without a separator and EOF without a final newline also end the block.
for (const [input, expected] of [
    [empty, preamble + '---\n\n' + title + stub + '---\n\n' + previous],
    [preamble + notes + previous, promoted],
    [preamble + notes.trimEnd(), preamble + '---\n\n' + title + notes.trimEnd()],
]) {
    withRepo(input, ({ prep, read }) => {
        prep(0);
        assert.equal(read(log), expected);
    });
}

withRepo(legacy, ({ prep, read }) => {
    prep(0);
    const output = read(log);
    assert.ok(output.includes(title));
    // The pinned script used the host clock. Only the new heading's date is variable.
    const normalize = text => text.replace(/^(## \[1\.1\.0\] - )\d{4}-\d{2}-\d{2}$/m, '$1<DATE>');
    assert.equal(normalize(output), normalize(read('legacy.golden.md')));
});

for (const [input, message] of [
    [original, 'would: promote 7 lines from [Unreleased] into [1.1.0]'],
    [empty, 'would: stub [1.1.0]'],
    [legacy, 'would: stub [1.1.0]'],
]) {
    withRepo(input, ({ prep, git, snapshot }) => {
        const before = snapshot();
        const output = prep(0, '--dry-run');
        assert.ok(output.split('\n').some(line => line.trim() === message), output);
        assert.equal(git('status', '--porcelain'), '');
        assert.deepEqual(snapshot(), before);
    });
}

withRepo(original, ({ env, file, read, write, run, prep, snapshot }) => {
    write('personal.txt', 'keep me');
    write('docs/CHANGELOG.md.tmp', 'also keep me');
    fs.mkdirSync(file('bin'));
    write('bin/mv', '#!/usr/bin/env bash\nexit 47\n');
    fs.chmodSync(file('bin/mv'), 0o755);
    env.PATH = file('bin') + path.delimiter + env.PATH;
    const before = snapshot();
    const output = prep(47);
    assert.equal(read(log), original);
    assert.ok(fs.existsSync(file('archived files/' + oldFile)));
    assert.ok(!fs.existsSync(file(oldFile)));
    assert.ok(fs.existsSync(file(newFile)));
    const commands = output.match(/^git reset --hard HEAD\nrm -f slickdeals-plus-v1\.1\.0\.js (docs\/\.sdp-prep\.[a-zA-Z0-9]+)$/m);
    assert.ok(commands, output);
    assert.ok(!fs.existsSync(file(commands[1])), 'temp file left after failed mv');
    run(bash, ['-ec', commands[0]]);
    assert.deepEqual(snapshot(), before);
});

function refusal(input, setup, status, reason, ...args) {
    withRepo(input, repo => {
        setup(repo);
        const before = repo.snapshot();
        const output = repo.prep(status, ...args);
        assert.match(output, reason);
        assert.doesNotMatch(output, /git reset --hard HEAD/);
        assert.deepEqual(repo.snapshot(), before);
    });
}

refusal(original, ({ env }) => { env.RELEASE_DATE = '2026-1-2'; }, 2, /RELEASE_DATE/);
refusal(legacy, ({ env }) => { env.RELEASE_DATE = ''; }, 2, /RELEASE_DATE/, '--dry-run');
refusal(original, ({ write, git }) => {
    write('README.md', 'staged work');
    git('add', 'README.md');
}, 1, /working tree not clean/);
refusal(original, ({ write }) => write('README.md', 'unsaved work'), 1, /working tree not clean/);
refusal(original, ({ write }) => write(newFile, 'my copy'), 1, /expected exactly one/);
refusal(original + '\n' + title, () => {}, 1, /CHANGELOG already has \[1\.1\.0\]/);
