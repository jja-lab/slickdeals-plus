'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const runner = path.resolve(__dirname, '../run.cjs');
const root = path.resolve(__dirname, '../..');
const tmp = process.env.SDP_TEST_TMP;

function fixture(name, files) {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir);
    for (const [file, code] of Object.entries(files)) {
        fs.writeFileSync(path.join(dir, file), code);
    }
    return dir;
}

function run(dir, expected) {
    const result = spawnSync(process.execPath, [runner, '--tests-dir', dir], {
        cwd: tmp,
        encoding: 'utf8',
        env: {
            ...process.env,
            SDP_TEST_FILE_TIMEOUT_MS: '2000',
            SDP_TEST_SUITE_TIMEOUT_MS: '10000',
        },
        timeout: 15_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return result.stdout.trimEnd().split('\n');
}

function relative(dir, file) {
    return path.relative(root, path.join(dir, file));
}

// Send evidence through inherited stdout before the runner deletes its root.
const record = `
    function record(pid) {
        console.log(JSON.stringify({ pid, tmp: process.env.SDP_TEST_TMP }));
    }
`;

function readRecord(line, parent) {
    const data = JSON.parse(line);
    assert.equal(path.dirname(data.tmp), parent);
    assert.equal(fs.existsSync(data.tmp), false, `Leaked temp root ${data.tmp}`);
    return data;
}

async function assertGone(pid) {
    assert.ok(Number.isInteger(pid) && pid > 0);
    // Allow the OS to reap the orphan after its process group is killed.
    for (let i = 0; i < 100; i++) {
        try {
            process.kill(pid, 0);
        } catch (error) {
            if (error.code === 'ESRCH') return;
            throw error;
        }
        await delay(20);
    }
    assert.fail(`Process ${pid} survived the timeout`);
}

async function main() {
    const good = fixture('passing', {
        'b.test.cjs': 'console.log("second")',
        'a.test.cjs': record + 'record(process.pid)',
        'helper.cjs': 'process.exit(1)',
    });
    const [goodRecord, ...goodOutput] = run(good, 0);
    readRecord(goodRecord, tmp);
    assert.deepEqual(goodOutput, [
        `PASS ${relative(good, 'a.test.cjs')}`,
        'second',
        `PASS ${relative(good, 'b.test.cjs')}`,
        'SUMMARY passed=2 failed=0 files=2',
    ]);
    const bad = fixture('failing', {
        'a.test.cjs': record + 'record(process.pid); process.exitCode = 7',
        'b.test.cjs': '',
    });
    const [badRecord, ...badOutput] = run(bad, 1);
    readRecord(badRecord, tmp);
    assert.deepEqual(badOutput, [
        `FAIL ${relative(bad, 'a.test.cjs')} (exit 7)`,
        `PASS ${relative(bad, 'b.test.cjs')}`,
        'SUMMARY passed=1 failed=1 files=2',
    ]);
    assert.deepEqual(run(fixture('empty', {}), 1), ['SUMMARY passed=0 failed=0 files=0']);

    // A file that passes but leaves a background child: the child must not outlive it.
    const leftover = fixture('leftover', {
        'leave.test.cjs': record + `
            const child = require('node:child_process').spawn(process.execPath,
                ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
            child.unref();
            record(child.pid);
        `,
    });
    const [leftoverRecord, ...leftoverOutput] = run(leftover, 0);
    assert.deepEqual(leftoverOutput, [
        `PASS ${relative(leftover, 'leave.test.cjs')}`,
        'SUMMARY passed=1 failed=0 files=1',
    ]);
    await assertGone(readRecord(leftoverRecord, tmp).pid);

    const hanging = fixture('grandchild', {
        'hang.test.cjs': record + `
            const child = require('node:child_process').spawn(process.execPath,
                ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
            record(child.pid);
            setInterval(() => {}, 1000);
        `,
    });
    const [grandchild] = assertTimeout(hanging);
    await assertGone(readRecord(grandchild, tmp).pid);

    const inner = fixture('inner', {
        'hang.test.cjs': record + 'record(process.pid); setInterval(() => {}, 1000)',
    });
    const middle = fixture('middle', {
        // Stagger the starts so the outer file budget expires first even with equal limits.
        'hang.test.cjs': record + `
            record(process.pid);
            setTimeout(() => {
                const child = require('node:child_process').spawn(process.execPath,
                    [${JSON.stringify(runner)}, '--tests-dir', ${JSON.stringify(inner)}],
                    { stdio: 'inherit' });
                child.on('exit', () => process.exit(2));
            }, 250);
        `,
    });
    const [middleLine, innerLine] = assertTimeout(middle);
    const middleRecord = readRecord(middleLine, tmp);
    await assertGone(readRecord(innerLine, middleRecord.tmp).pid);
}

function assertTimeout(dir) {
    const lines = run(dir, 1);
    assert.deepEqual(lines.splice(-2), [
        `FAIL ${relative(dir, 'hang.test.cjs')} (file timeout)`,
        'SUMMARY passed=0 failed=1 files=1',
    ]);
    return lines;
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
