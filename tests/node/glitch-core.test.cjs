'use strict';

const assert = require('node:assert/strict');
const { loadModules, readSource } = require('../lib/load-modules.cjs');

const source = readSource().text;
const ordinary = {
    titleText: 'ordinary item', currentPrice: 10, originalPrice: 20, percent: 0,
    votes: 0, isPromoted: false, hasData: true,
};
const tierA = { titleText: 'price glitch' };
const ratio = { currentPrice: 5, originalPrice: 200 };
const discount = { percent: 70 };
const cases = [
    // Label, deal overrides, expected fields, settings, optional API record.
    ['Tier-A always alerts', {
        titleText: 'dewalt drill price glitch $5', ...ratio, percent: 97, votes: 50,
    }, { alert: true, tier: 'A' }],
    ['unpaired Tier-C', {
        titleText: 'clearance sale towels $12', currentPrice: 12, originalPrice: 15, percent: 20, votes: 5,
    }, { alert: false, tier: null, score: 0 }],
    ['paired Tier-B', {
        titleText: 'milwaukee drill set 75% off', currentPrice: 25, originalPrice: 200, percent: 87, votes: 30,
    }, { alert: true, tier: 'B', score: 3.5 }],
    ['unpaired Tier-B', {
        titleText: 'milwaukee branded mug $12', currentPrice: 12, originalPrice: 14, percent: 14, votes: 10,
    }, { alert: false, tier: null, score: 0 }],
    ['unparseable sale price', {
        titleText: 'mystery item', currentPrice: NaN, originalPrice: 100,
    }, { alert: true, manualReview: true }],
    ['missing list price', {
        titleText: 'milwaukee drill set on sale', currentPrice: 25, originalPrice: NaN, percent: 80, votes: 10,
    }, { alert: true, manualReview: false }],
    ['promoted', {
        titleText: 'price glitch sponsored', currentPrice: 1, originalPrice: 500, percent: 99,
        votes: 100, isPromoted: true,
    }, { alert: false, score: 0 }],

    ['below low', { ...ratio, ...discount }, { alert: false, score: 5 }, { glitchSensitivity: 'low' }],
    ['at low', { ...ratio, ...discount, votes: 200 }, { alert: true, score: 6 }, { glitchSensitivity: 'low' }],
    ['below medium', ratio, { alert: false, score: 3 }, { glitchSensitivity: 'medium' }],
    ['at medium', { ...discount, votes: 500 }, { alert: true, score: 4 }, { glitchSensitivity: 'medium' }],
    ['below high', { votes: 200 }, { alert: false, score: 1 }, { glitchSensitivity: 'high' }],
    ['at high', discount, { alert: true, score: 2 }, { glitchSensitivity: 'high' }],

    ['absent watchlist', tierA, { alert: true, tier: 'A', score: 3 }, {}],
    ['malformed watchlist', tierA, { alert: false, tier: null, score: 0 },
        { glitchKeywords: { A: ['price glitch'], B: [], C: null } }],
    ['no API deal', ratio, { alert: false, score: 3 }, {}, undefined],
    ['fire deal', ratio, { alert: true, score: 4 }, {}, { isFireDeal: true }],
];

function checkCore(text) {
    const { GlitchAlertModule: core, ConstantsModule } = loadModules({ source: text });
    const failures = new Map();

    // Collect comparison failures so even a failing self-test runs the whole table.
    // Loading or evaluating a mutant must succeed for it to count as detected.
    function check(label, actual, expected) {
        const fields = Object.fromEntries(Object.keys(expected).map(key => [key, actual[key]]));
        try {
            assert.deepEqual(fields, expected, label);
        } catch (error) {
            if (!(error instanceof assert.AssertionError)) throw error;
            failures.set(label, error);
        }
    }

    const result = core.runSelfTest();
    check('self-test', result, { passed: 8, failed: 0 });
    for (const [label, deal, expected, settings = ConstantsModule.DEFAULTS, api] of cases) {
        check(label, core.evaluateDealAnomaly({ ...ordinary, ...deal }, api, settings), expected);
    }
    const before = core.hasAlerted('round-trip');
    core.markAlerted('round-trip');
    check('dedup round-trip', { before, after: core.hasAlerted('round-trip') }, { before: false, after: true });
    return { result, failures };
}

const baseline = checkCore(source);
if (baseline.failures.size) throw new AggregateError([...baseline.failures.values()], 'Glitch core failures');
console.log(`Glitch self-test ${baseline.result.passed}/8 passed, ${cases.length + 1} table cases passed`);

// Only a fresh page distinguishes persistent eviction from per-page dedup.
const store = new Map();
const first = loadModules({ store }).GlitchAlertModule;
for (let i = 0; i < 500; i++) first.markAlerted(`deal-${i}`);
assert.equal(loadModules({ store }).GlitchAlertModule.hasAlerted('deal-0'), true);
first.markAlerted('deal-500');
const reload = loadModules({ store }).GlitchAlertModule;
assert.equal(reload.hasAlerted('deal-0'), false);
assert.equal(reload.hasAlerted('deal-1'), true);
assert.equal(reload.hasAlerted('deal-500'), true);

function negativeControl(name, original, replacement, expectedFailure) {
    assert.equal(source.split(original).length - 1, 1, `${name} must have one target`);
    const mutant = source.replace(original, replacement);
    assert.notEqual(mutant, source, `${name} must change the source`);
    const { failures } = checkCore(mutant);
    assert.ok(failures.has(expectedFailure), `${name} escaped ${expectedFailure}`);
    console.log(`${name} detected by ${expectedFailure}`);
}

negativeControl('M1',
    'const SENSITIVITY_THRESHOLD = { low: 6, medium: 4, high: 2 };',
    'const SENSITIVITY_THRESHOLD = { low: 6, medium: 5, high: 2 };',
    'at medium');
negativeControl('M2',
    "const alertByCombo = (topTier === 'A') || (tierBHit && priceAnomaly);",
    'const alertByCombo = (tierBHit && priceAnomaly);',
    'absent watchlist');
