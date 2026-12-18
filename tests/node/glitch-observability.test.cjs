'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadModules } = require('../lib/load-modules.cjs');

const title = 'Price Mistake Desk';
const expectedToast = [
    'Glitch/home-run deal: Price Mistake Desk (extreme discount: 75% off; Tier-A keyword: "price mistake")',
    'success', 6000,
];
const highlight = 'sdp-glitch-alert';

function element() {
    const classes = new Set();
    return {
        dataset: {}, style: {},
        classList: {
            add: (...names) => names.forEach(name => classes.add(name)),
            remove: (...names) => names.forEach(name => classes.delete(name)),
            toggle: (name, force) => force ? classes.add(name) : classes.delete(name),
            contains: name => classes.has(name),
        },
    };
}

function fixture(options) {
    const { GlitchAlertModule: glitch, logs } = loadModules(options);
    const toasts = [];
    const input = {
        card: { dataset: { threadid: '42' } },
        el: {
            hasData: true, titleEl: { innerText: '  ' + title + '  ' }, titleText: title.toLowerCase(),
            currentPrice: 25, originalPrice: 100, percent: 75,
        },
        settings: { glitchAlerts: true, glitchSensitivity: 'medium' },
        wrapper: element(),
        lookup: () => undefined,
        toast: (...args) => toasts.push(args),
    };
    return { glitch, input, logs, toasts };
}

test('alerts highlight every pass and toast once with the original message', () => {
    const { glitch, input, toasts } = fixture();
    assert.equal(glitch.status().lastAlert, null);
    glitch.processCard(input);
    const first = glitch.status();
    assert.equal(first.evaluated, 1);
    assert.equal(first.alerted, 1);
    assert.equal(first.highlighted, 1);
    assert.equal(first.toasted, 1);
    assert.equal(first.manualReview, 0);
    assert.equal(first.lastAlert.threadId, '42');
    assert.equal(first.lastAlert.score, 5);
    assert.equal(first.lastAlert.tier, 'A');
    assert.equal(first.lastAlert.manualReview, false);
    assert.ok(Number.isFinite(first.lastAlert.at));
    assert.ok(input.wrapper.classList.contains(highlight));
    assert.deepEqual(toasts, [expectedToast]);

    input.wrapper.classList.remove(highlight);
    glitch.processCard(input);
    const second = glitch.status();
    assert.equal(second.alerted, 2);
    assert.equal(second.highlighted, 2);
    assert.equal(second.toasted, 1);
    assert.equal(second.suppressedByDedup, 1);
    assert.ok(input.wrapper.classList.contains(highlight));
    assert.deepEqual(toasts, [expectedToast]);
});

test('missing thread id skips lookup and toast but still highlights', () => {
    const { glitch, input, toasts } = fixture();
    input.card = { dataset: {}, querySelector: () => null, closest: () => null };
    input.lookup = () => { throw new Error('unexpected lookup'); };
    glitch.processCard(input);
    const state = glitch.status();
    assert.equal(state.missingThreadId, 1);
    assert.equal(state.highlighted, 1);
    assert.equal(state.toasted, 0);
    assert.equal(state.suppressedByDedup, 0);
    assert.equal(state.errors, 0);
    assert.ok(input.wrapper.classList.contains(highlight));
    assert.equal(toasts.length, 0);
});

test('descendant takes precedence over ancestor and the resolved id goes to lookup', () => {
    const { glitch, input } = fixture();
    const ids = [];
    input.lookup = id => { ids.push(id); return { isFireDeal: true }; };
    input.card = {
        dataset: {},
        querySelector: selector => selector === '[data-threadid]' ? { dataset: { threadid: 'child' } } : null,
        closest: selector => selector === '[data-threadid]' ? { dataset: { threadid: 'parent' } } : null,
    };
    glitch.processCard(input);
    input.card.querySelector = () => null;
    glitch.processCard(input);
    assert.deepEqual(ids, ['child', 'parent']);
    assert.equal(glitch.status().lastAlert.score, 6);
    assert.equal(glitch.status().toasted, 2);
});

test('quiet verdict removes a stale highlight', () => {
    const { glitch, input, toasts } = fixture();
    input.wrapper.classList.add(highlight);
    input.el.titleText = 'ordinary desk';
    glitch.processCard(input);
    const state = glitch.status();
    assert.equal(state.evaluated, 1);
    assert.equal(state.alerted, 0);
    assert.equal(state.highlighted, 0);
    assert.equal(input.wrapper.classList.contains(highlight), false);
    assert.equal(toasts.length, 0);
});

test('manual review keeps its warning toast', () => {
    const { glitch, input, toasts } = fixture();
    input.el.currentPrice = NaN;
    glitch.processCard(input);
    const state = glitch.status();
    assert.equal(state.manualReview, 1);
    assert.equal(state.lastAlert.manualReview, true);
    assert.deepEqual(toasts, [[
        'Possible glitch — review: Price Mistake Desk (unparseable sale price — needs manual review)',
        'warning', 6000,
    ]]);
});

test('evaluation, lookup and closest errors are contained and warned once each without debug', () => {
    const { glitch, input, logs, toasts } = fixture();
    assert.equal(glitch.status().lastError, null);
    function check(overrides, count, id, message) {
        assert.doesNotThrow(() => glitch.processCard({ ...input, ...overrides }));
        const state = glitch.status();
        assert.equal(state.errors, count);
        assert.equal(state.lastError.message, message);
        assert.ok(Number.isFinite(state.lastError.at));
        const warnings = logs.filter(([level]) => level === 'warn');
        assert.equal(warnings.length, count);
        assert.deepEqual(warnings.at(-1), ['warn', '[Slickdeals+]', 'glitch alert error', id, message]);
    }
    check({ settings: {
        ...input.settings,
        get glitchKeywords() { throw new Error('keywords'); },
    } }, 1, '42', 'keywords');
    check({ lookup() { throw new Error('lookup'); } }, 2, '42', 'lookup');
    check({ card: {
        dataset: {}, querySelector: () => null,
        closest() { throw new Error('closest'); },
    } }, 3, undefined, 'closest');
    assert.equal(toasts.length, 0);
});

test('an unprintable toast failure still records a warning and preserves the highlight', () => {
    const { glitch, input, logs } = fixture();
    input.toast = () => { throw Object.create(null); };
    assert.doesNotThrow(() => glitch.processCard(input));
    const state = glitch.status();
    assert.equal(state.errors, 1);
    assert.equal(state.highlighted, 1);
    assert.equal(state.toasted, 0);
    assert.ok(state.lastError.message);
    assert.deepEqual(logs.at(-1), ['warn', '[Slickdeals+]', 'glitch alert error', '42', state.lastError.message]);
});

test('status snapshots protect counters and nested records', () => {
    const { glitch, input } = fixture();
    glitch.processCard(input);
    glitch.processCard({ ...input, lookup() { throw new Error('offline'); } });
    const snapshot = glitch.status();
    snapshot.alerted = 100;
    snapshot.lastAlert.score = 100;
    snapshot.lastError.message = 'edited';
    snapshot.lastEvaluated.sensitivity = 'low';
    const current = glitch.status();
    assert.notEqual(snapshot, current);
    assert.equal(current.alerted, 1);
    assert.equal(current.lastAlert.score, 5);
    assert.equal(current.lastError.message, 'offline');
    assert.equal(current.lastEvaluated.sensitivity, 'medium');
});

test('page dedup survives persistent eviction and ends on reload', () => {
    const store = new Map();
    const { glitch, input, toasts } = fixture({ store });
    glitch.processCard(input);
    for (let i = 0; i < 501; i++) glitch.markAlerted('other-' + i);
    assert.equal(glitch.hasAlerted(42), true);
    glitch.processCard(input);
    assert.equal(toasts.length, 1);
    assert.equal(glitch.status().toasted, 1);
    assert.equal(glitch.status().suppressedByDedup, 1);
    const reload = loadModules({ store }).GlitchAlertModule;
    assert.equal(reload.hasAlerted('42'), false);
    assert.equal(reload.hasAlerted('other-500'), true);
    assert.equal(reload.status().evaluated, 0);
    assert.equal(reload.status().lastAlert, null);
});

test('self-test restores both dedup records even with a fixed clock', () => {
    const { glitch } = fixture({ globals: { Date: class extends Date { static now() { return 123; } } } });
    for (let i = 0; i < 2; i++) {
        const result = glitch.runSelfTest();
        assert.equal(result.passed, 8);
        assert.equal(result.failed, 0);
        assert.equal(glitch.hasAlerted('__sdplus_selftest__123'), false);
    }
});

test('lastEvaluated captures the settings for each call across a disabled interval', () => {
    const { glitch, input } = fixture();
    assert.equal(glitch.status().lastEvaluated, null);
    input.settings.glitchSensitivity = 'high';
    glitch.processCard(input);
    assert.equal(glitch.status().lastEvaluated.sensitivity, 'high');
    input.settings.glitchAlerts = false;
    input.settings.glitchSensitivity = 'low';
    const paused = glitch.status();
    assert.equal(paused.evaluated, 1);
    assert.equal(paused.alerted, 1);
    assert.equal(paused.lastEvaluated.enabled, true);
    assert.equal(paused.lastEvaluated.sensitivity, 'high');
    assert.ok(Number.isFinite(paused.lastEvaluated.at));
    input.settings.glitchAlerts = true;
    glitch.processCard(input);
    const resumed = glitch.status();
    assert.equal(resumed.lastEvaluated.sensitivity, 'low');
    assert.equal(resumed.evaluated, 2);
    assert.equal(resumed.alerted, 2);
});

function pipeline() {
    const card = element();
    const wrapper = element();
    const document = { querySelectorAll: () => [card] };
    const { ProcessingModule, ConstantsModule, GlitchAlertModule: glitch, ToastModule, logs } =
        loadModules({ globals: { document } });
    card.dataset.threadid = '42';
    card.closest = selector => selector === 'li' ? wrapper : null;
    card.querySelector = selector => selector === ConstantsModule.SELECTORS.dealTitle ? { textContent: title } : null;
    card.querySelectorAll = () => [];
    const settings = { ...ConstantsModule.DEFAULTS };
    const data = {
        lookup: () => ({ finalPriceText: '$25', listPriceText: '$100', discount: 75 }),
    };
    const processing = ProcessingModule({
        settings: { getSettings: () => settings, getOriginalPosCounter: () => 1 },
        data,
    });
    const toasts = [];
    ToastModule.show = (...args) => toasts.push(args);
    function pass() {
        delete card.dataset.sdpProcessed;
        return processing.processCards([card]);
    }
    return { pass, settings, data, card, wrapper, glitch, toasts, logs };
}

test('processCards uses the current toast function and preserves counts across toggles', async () => {
    const { pass, settings, wrapper, glitch, toasts } = pipeline();
    settings.glitchAlerts = true;
    await pass();
    assert.deepEqual(toasts, [expectedToast]);
    assert.ok(wrapper.classList.contains(highlight));
    await pass();
    assert.deepEqual(toasts, [expectedToast]);
    assert.equal(glitch.status().evaluated, 2);
    assert.equal(glitch.status().suppressedByDedup, 1);

    settings.glitchAlerts = false;
    await pass();
    assert.equal(glitch.status().evaluated, 2);
    assert.equal(glitch.status().suppressedByDedup, 1);
    settings.glitchAlerts = true;
    await pass();
    assert.equal(glitch.status().evaluated, 3);
    assert.equal(glitch.status().suppressedByDedup, 2);
    assert.deepEqual(toasts, [expectedToast]);
});

test('processCards leaves alerts untouched by default', async () => {
    const { pass, settings, card, glitch, toasts } = pipeline();
    assert.equal(settings.glitchAlerts, false);
    await pass();
    assert.equal(card.dataset.sdpLinksProcessed, 'true');
    assert.equal(toasts.length, 0);
    assert.equal(glitch.status().evaluated, 0);
    assert.equal(glitch.status().lastEvaluated, null);
});

test('an alert lookup failure still allows link processing', async () => {
    const { pass, settings, data, card, glitch, toasts } = pipeline();
    settings.glitchAlerts = true;
    const lookup = data.lookup;
    const ids = [];
    data.lookup = id => {
        ids.push(id);
        if (ids.length === 1) return lookup(id); // getDealData
        throw new Error('alert lookup');
    };
    await pass();
    assert.deepEqual(ids, ['42', '42']);
    assert.equal(glitch.status().errors, 1);
    assert.equal(glitch.status().lastError.message, 'alert lookup');
    assert.equal(toasts.length, 0);
    assert.equal(card.dataset.sdpLinksProcessed, 'true');
});

test('the outer catch warns and continues if processCard itself throws', async () => {
    const { pass, settings, card, glitch, logs } = pipeline();
    settings.glitchAlerts = true;
    glitch.processCard = () => { throw new Error('unexpected failure'); };
    await pass();
    assert.equal(logs.filter(([level]) => level === 'warn').length, 1);
    assert.equal(card.dataset.sdpLinksProcessed, 'true');
});

test('ProcessingModule delegates once inside the guarded try block', () => {
    const source = loadModules().ProcessingModule.toString();
    assert.equal(source.match(/\bprocessCard\s*\(/g)?.length, 1);
    assert.doesNotMatch(source, /\bevaluateDealAnomaly\s*\(/);
    const call = source.match(
        /if\s*\(s\.glitchAlerts\)\s*\{\s*try\s*\{\s*GlitchAlertModule\.processCard\(\{([^{}]*)\}\)/
    );
    assert.ok(call, 'expected a guarded processCard call');
    for (const name of ['card', 'el', 'settings', 'wrapper', 'lookup', 'toast']) {
        assert.match(call[1], new RegExp('(?:^|,)\\s*' + name + '\\s*(?=:|,|$)'));
    }
});
