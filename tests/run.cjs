'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scriptPath } = require('./lib/load-modules.cjs');

const root = path.resolve(__dirname, '..');
const fixtureMode = process.argv[2] === '--tests-dir';

function limit(name, fallback) {
    const value = Number(process.env[name]);
    return fixtureMode && Number.isInteger(value) && value > 0 && value < fallback ? value : fallback;
}

const fileLimit = limit('SDP_TEST_FILE_TIMEOUT_MS', 90_000);
const deadline = performance.now() + limit('SDP_TEST_SUITE_TIMEOUT_MS', 420_000);

function killGroup(pid) {
    // Negative one would signal every process we can reach.
    if (!Number.isInteger(pid) || pid <= 1) throw new Error(`Invalid process group ${pid}`);
    try {
        process.kill(-pid, 'SIGKILL');
    } catch (error) {
        // ESRCH: the group is gone. EPERM: macOS reports this for a group whose
        // only remaining members are zombies, so nothing is left to signal.
        if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
    }
}

// A nested runner detaches its own children. Their records survive the death
// of the enclosing group. Walk only this run's tree, without following links.
function killRecordedGroups(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            killRecordedGroups(file);
        } else if (entry.isFile()) {
            const match = /^\.sdp-pgid-([1-9]\d*)$/.exec(entry.name);
            if (match) {
                killGroup(Number(match[1]));
                fs.unlinkSync(file);
            }
        }
    }
}

async function runNode(args, tmp) {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) return 'suite timeout';
    const timeout = Math.min(fileLimit, remaining);
    const child = spawn(process.execPath, args, {
        cwd: root, detached: true, stdio: 'inherit',
        env: { ...process.env, SDP_TEST_TMP: tmp },
    });
    const record = path.join(tmp, `.sdp-pgid-${child.pid}`);
    if (child.pid) {
        try {
            fs.writeFileSync(record, '');
        } catch (error) {
            killGroup(child.pid);
            throw error;
        }
    }
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        killGroup(child.pid);
    }, timeout);
    const reason = await new Promise(resolve => {
        child.once('error', error => resolve(error.message));
        child.once('exit', (code, signal) => {
            resolve(signal || (code === 0 ? null : `exit ${code}`));
        });
    });
    clearTimeout(timer);
    if (child.pid) {
        // A file that exits on its own can leave git, bash or node descendants
        // in its group. One that still holds stdout would stall whoever reads it.
        killGroup(child.pid);
        fs.rmSync(record, { force: true });
    }
    if (!timedOut) return reason;
    killRecordedGroups(tmp);
    return timeout === remaining ? 'suite timeout' : 'file timeout';
}

async function main() {
    if (process.argv.length !== (fixtureMode ? 4 : 2)) {
        throw new Error('Usage: node tests/run.cjs [--tests-dir <dir>]');
    }
    const script = scriptPath();
    const dir = fixtureMode ? path.resolve(process.argv[3]) : path.join(root, 'tests/node');
    const files = fs.readdirSync(dir, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith('.test.cjs'))
        .map(entry => path.join(dir, entry.name))
        .sort();

    const parent = process.env.SDP_TEST_TMP || os.tmpdir();
    const tmp = fs.mkdtempSync(path.join(path.resolve(parent), 'sdp-test-'));
    process.once('exit', () => {
        try {
            killRecordedGroups(tmp);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
    process.once('SIGINT', () => process.exit(1));
    process.once('SIGTERM', () => process.exit(1));

    const syntaxError = await runNode(['--check', script], tmp);
    if (syntaxError) console.error(`Syntax check failed for ${path.basename(script)} (${syntaxError})`);
    let passed = 0;
    for (const file of files) {
        const reason = await runNode([file], tmp);
        const name = path.relative(root, file);
        if (reason) {
            console.log(`FAIL ${name} (${reason})`);
        } else {
            console.log(`PASS ${name}`);
            passed++;
        }
    }
    console.log(`SUMMARY passed=${passed} failed=${files.length - passed} files=${files.length}`);
    if (syntaxError || files.length === 0 || passed !== files.length) process.exitCode = 1;
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
