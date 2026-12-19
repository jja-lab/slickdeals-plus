'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { loadModules, readSource } = require('../lib/load-modules.cjs');
const { parseXml, fakeClock, fakeLocks, fakeFetch, fakePage, flush } = require('./radar-helpers.cjs');

const sample = fs.readFileSync(path.join(__dirname, '../fixtures/rss/rss-sample.xml'), 'utf8');
const startTime = Date.parse('2026-12-18T04:44:00Z');
const NEXT = 'sdPlus_radar_nextAllowedAt';
const LAST = 'sdPlus_radar_lastPoll';
const LEASE = 'sdPlus_radar_lease';
const feedPath = '/newsearch.php?mode=search&searcharea=deals&searchin=first&rss=1&q=';
const enabled = { glitchAlerts: true, radarEnabled: true };
const watch = (...A) => ({ A, B: [], C: [] });
const feed = (...items) => '<rss><channel>' + items.join('') + '</channel></rss>';
function item(id, title = 'Glitch $10', description = '', date = startTime) {
    return '<item><title><![CDATA[' + title + ']]></title><description><![CDATA[' + description +
        ']]></description><link> https://slickdeals.net/f/' + id + '-deal </link><guid> thread-' + id +
        ' </guid><pubDate>' + new Date(date).toUTCString() + '</pubDate></item>';
}

function world({ store = new Map(), locks = fakeLocks(), time = startTime } = {}) {
    const clock = fakeClock(time);
    const { fetchText, calls } = fakeFetch(clock);
    let serial = 0;
    function tab(settings = enabled, overrides = {}, globals = {}) {
        const modules = loadModules({ store, globals: { AbortController, ...globals } });
        const glitch = modules.GlitchAlertModule;
        const hits = [], evaluations = [], toasts = [];
        const evaluate = glitch.evaluateDealAnomaly;
        glitch.evaluateDealAnomaly = (el, api, current) => {
            evaluations.push({ el, api, current });
            return evaluate(el, api, current);
        };
        // A page stub means the test wants the real toasts.
        if (!globals.document) modules.ToastModule.show = (...args) => toasts.push(args);
        const context = { settings: { getSettings: () => settings } };
        const radar = modules.RadarModule(context, {
            locks, store, fetchText, parseXml, random: () => 0.5, tabId: 'tab-' + ++serial,
            now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
            notify: hit => hits.push(hit), ...overrides
        });
        function sync(next) {
            settings = next;
            radar.sync(next);
        }
        return { radar, sync, hits, evaluations, toasts, glitch, status: glitch.status, modules, context };
    }
    async function reply(...args) {
        calls.at(-1).reply(...args);
        await flush();
    }
    return { store, locks, tab, calls, reply, ...clock };
}

async function running(settings, overrides) {
    const w = world();
    const t = w.tab(settings, overrides);
    t.radar.start();
    await flush();
    assert.equal(w.calls.length, 1);
    return { ...w, ...t };
}

test('fixture parser handles entities, CDATA and malformed documents', () => {
    const xml = '<rss><channel>&lt;&gt;&amp;&quot;&apos;<![CDATA[&lt;]]></channel></rss>';
    assert.equal(parseXml(xml).querySelector('rss > channel').textContent, '<>&"\'&lt;');
    for (const bad of ['<rss>', '<a></b>', '<a/><b/>', '<a>&invalid;</a>', '<a><']) {
        assert.equal(parseXml(bad).getElementsByTagName('parsererror').length, 1);
    }
});

test('sample identities, CDATA, plain text, first offers and description discounts', async () => {
    const w = await running({ ...enabled, glitchKeywords: watch('revlon', 'talladega', 'prego', 'apple',
        'nintendo', 'target', 'campbell', 'batiste') });
    await w.reply(sample);
    assert.deepEqual(w.hits.map(hit => hit.threadId),
        ['20551983', '20551971', '20551956', '20551947', '20551938', '20551935', '20551923', '20551893']);
    assert.deepEqual(w.hits.map(hit => hit.price), [1.64, 8.37, 1.50, 374, NaN, NaN, 2.40, 2.49]);
    assert.deepEqual(w.evaluations.map(({ el }) => el.percent), [40, NaN, 35, NaN, NaN, NaN, 35, NaN]);
    assert.match(w.hits[0].title, /S&S/);
    assert.match(w.hits[0].link, /rss&utm_content/);
    assert.match(w.hits[1].title, /^Talladega Nights:/);
    assert.equal(w.status().radarHits, 8);
    assert.equal(w.status().radarSkipped, 0);
    for (const { el, api } of w.evaluations) {
        assert.equal(el.titleText, el.titleText.toLowerCase());
        assert.equal(el.votes, 0);
        assert.equal(el.isPromoted, false);
        assert.equal(el.hasData, true);
        assert.equal(api, undefined);
    }
});

test('invalid identity and dates are skipped, with inclusive time boundaries', async () => {
    const w = await running();
    await w.reply(feed(
        item(1).replace('thread-1', 'thread-2'), item(2).replace('thread-2', ''),
        item(3).replace('https:', 'http:'), item(4).replace(/<link>.*<\/link>/, ''),
        item(5, undefined, '', NaN), item(6, undefined, '', startTime - 1_801_000),
        item(7, undefined, '', startTime + 301_000), item(8, undefined, '', startTime - 1_800_000),
        item('009', undefined, '', startTime + 300_000)
    ));
    assert.deepEqual(w.hits.map(hit => hit.threadId), ['8', '009']);
    assert.equal(w.status().radarSkipped, 4);
    assert.equal(w.status().radarErrors, 0);
});

test('remove reference spans before extracting whole dollar tokens, with title priority', async () => {
    const cases = [
        ['(Reg. $75)', '', NaN, 75],
        ['was $200, now $49', '', 49, 200],
        ['was $2,499.00, now $1,299.99', '', 1299.99, 2499],
        ['Reg $59 List $89 $49.', 'was $95', 49, 59],
        ['mSrP $70 $0.01', '', 0.01, 70],
        ['$10', 'List $125, now $1', 10, 125],
        ['no amount', 'price $99', NaN, NaN],
        ...['$1,29', '$49.9', '$1.299', '$49.999', '$12,1234'].flatMap(bad => [
            [bad, '', NaN, NaN], ['was ' + bad + ' now $12', '', 12, NaN],
            [bad + ' $49.', 'Reg. ' + bad, 49, NaN]
        ])
    ];
    const w = await running();
    await w.reply(feed(...cases.map(([title, description], i) => item(i, 'Glitch ' + title, description))));
    assert.deepEqual(w.evaluations.map(({ el }) => [el.currentPrice, el.originalPrice]),
        cases.map(row => row.slice(2)));
});

test('existing watchlist and scoring enforce Tier B pairing, Tier A review and Tier C exclusion', async () => {
    const w = await running();
    await w.reply(feed(
        item(1, 'DeWalt $40', '40% off'), item(2, 'DeWalt $40', '35% off'), item(3, 'DeWalt $40'),
        item(4, 'DeWalt 35% off $40', '80% off'), item(5, 'SSD', '$10 80% off'),
        item(6, 'Clearance $1 was $200 90% off'), item(7, 'Price Mistake', '$30'),
        item(8, 'Other $1 was $200 90% off'), item(9, 'Ryobi $9', 'MSRP $150')
    ));
    assert.deepEqual(w.hits.map(hit => hit.threadId), ['1', '7', '9']);
    assert.equal(w.hits[0].verdict.tier, 'B');
    assert.equal(w.hits[1].verdict.manualReview, true);
    assert.ok(Number.isNaN(w.hits[1].price));
    assert.deepEqual(w.evaluations.map(({ el }) => el.percent), [40, 35, NaN, 35, NaN, 94]);
    assert.equal(w.status().radarSkipped, 0);
});

test('a malformed present list stays empty, then an import changes the next evaluation', async () => {
    const w = await running({ ...enabled, glitchKeywords: { A: ['glitch'] } });
    const xml = feed(item(1), item(2, 'Special $9'), item(3, 'Lamp $9'));
    await w.reply(xml);
    assert.equal(w.evaluations.length, 0);
    for (const term of ['special', 'lamp']) {
        await w.tick(75_000);
        const imported = { ...enabled, glitchKeywords: watch(term) };
        w.sync(imported);
        await w.reply(xml);
        assert.equal(w.evaluations.at(-1).current, imported);
    }
    assert.deepEqual(w.hits.map(hit => hit.threadId), ['2', '3']);
    assert.equal(w.calls.length, 3);
});

test('dedup spans cards and polls, even after persistent FIFO eviction on the same page', async () => {
    const w = await running();
    let cardToasts = 0;
    function card(threadid) {
        w.glitch.processCard({
            card: { dataset: { threadid } }, el: { titleText: 'glitch', currentPrice: 10, hasData: true },
            settings: enabled, wrapper: { classList: { toggle() {} } }, lookup: () => undefined,
            toast: () => cardToasts++
        });
    }
    card('1');
    const xml = feed(item(1), item(2), item(2));
    await w.reply(xml);
    card('2');
    assert.equal(cardToasts, 1);
    for (let i = 0; i < 501; i++) w.glitch.markAlerted('other-' + i);
    assert.ok(!JSON.parse(w.store.get('sdPlus_seen_alerts')).ids.includes('1'));
    await w.tick(75_000);
    await w.reply(xml);
    assert.deepEqual(w.hits.map(hit => hit.threadId), ['2']);
    assert.equal(w.status().radarPolls, 2);
    assert.equal(w.status().radarHits, 1);
});

test('bad XML, missing channel, embedded parsererror and non-XML MIME back off, empty RSS succeeds', async () => {
    for (const args of [
        ['<rss><channel></rss>'], ['<rss/>'], ['<rss><wrapper><channel/></wrapper></rss>'],
        [feed('<item><parsererror/></item>')], [feed(item(1)), 200, 'text/html'], [feed(), 200, null]
    ]) {
        const w = await running();
        await w.reply(...args);
        assert.equal(w.status().radarErrors, 1);
        assert.equal(w.store.get(NEXT), w.now() + 150_000);
        assert.equal(w.store.has(LAST), false);
        assert.equal(w.hits.length, 0);
        await w.tick(150_000);
        await w.reply(feed(), 200, 'application/rss+xml');
        assert.equal(w.status().radarErrors, 1);
        assert.equal(w.status().radarLastPollAt, w.now());
        assert.equal(w.store.get(LAST), w.now());
        assert.equal(w.store.get(NEXT), w.now() + 75_000);
    }
});

test('exclusive lock yields one fetch per cycle for ten cycles and respects cooldown on handoff', async () => {
    const w = world();
    const a = w.tab(), b = w.tab();
    a.radar.start();
    b.radar.start();
    await flush();
    assert.equal(w.locks.holder.name, 'sdPlus-radar-leader');
    assert.equal(w.locks.holder.mode, 'exclusive');
    assert.equal(w.locks.queue.length, 1);
    assert.equal(a.status().radarLeader, true);
    assert.equal(b.status().radarLeader, false);
    for (let cycle = 0; cycle < 10; cycle++) {
        if (cycle) await w.tick(75_000);
        assert.equal(w.calls.length, cycle + 1);
        assert.equal(w.calls[cycle].at, startTime + cycle * 75_000);
        await w.reply();
    }
    a.radar.stop();
    await w.tick(74_999);
    assert.equal(a.status().radarLeader, false);
    assert.equal(b.status().radarLeader, true);
    assert.equal(w.calls.length, 10);
    await w.tick(1);
    assert.equal(w.calls.length, 11);
    await w.reply();
    assert.equal(a.status().radarPolls, 10);
    assert.equal(b.status().radarPolls, 1);
    b.radar.stop();
    await flush();
    assert.equal(w.timers.size, 0);
    assert.equal(w.locks.holder, null);
});

test('a waiting tab cancels its lock request when disabled', async () => {
    const w = world();
    const a = w.tab(), b = w.tab();
    a.radar.start();
    b.radar.start();
    await flush();
    const waiter = w.locks.queue[0];
    b.sync({ ...enabled, radarEnabled: false });
    assert.ok(waiter.signal.aborted);
    assert.equal(w.locks.queue.length, 0);
    a.radar.stop();
    await w.tick(900_000);
    assert.equal(w.calls.length, 1);
    assert.equal(w.locks.holder, null);
    assert.equal(w.timers.size, 0);
});

test('429 survives a handoff, and an early wake rechecks the shared cooldown', async () => {
    const w = await running();
    const b = w.tab();
    b.radar.start();
    await w.reply('', 429);
    assert.equal(w.store.get(NEXT), startTime + 300_000);
    w.radar.stop();
    await w.tick(299_999);
    assert.equal(b.status().radarLeader, true);
    assert.equal(w.calls.length, 1);
    w.store.set(NEXT, startTime + 320_000);
    await w.tick(20_000);
    assert.equal(w.calls.length, 1);
    await w.tick(1);
    assert.equal(w.calls.length, 2);
});

test('a reserved cooldown survives a pending handoff and repeated restarts', async () => {
    const w = await running();
    const b = w.tab();
    b.radar.start();
    const until = w.store.get(NEXT);
    assert.equal(until, startTime + 75_000);
    w.radar.stop();
    assert.ok(w.calls[0].signal.aborted);
    for (let i = 0; i < 4; i++) {
        await w.tick(10_000);
        b.radar.stop();
        b.radar.start();
    }
    await w.tick(until - w.now() - 1);
    assert.equal(w.calls.length, 1);
    assert.equal(w.store.get(NEXT), until);
    await w.tick(1);
    assert.equal(w.calls.length, 2);
    assert.equal(w.calls[1].at, until);
});

test('jitter stays in range, ignores corrupt future timestamps and preserves later reservations', async () => {
    for (const [random, delay] of [[0, 60_000], [0.5, 75_000], [0.999999, 90_000]]) {
        const w = world();
        w.store.set(NEXT, w.now() + 900_001);
        const t = w.tab(enabled, { random: () => random });
        t.radar.start();
        await flush();
        assert.equal(w.calls.length, 1);
        assert.equal(w.store.get(NEXT), w.now() + delay);
        const later = w.now() + 300_000;
        w.store.set(NEXT, later);
        await w.tick(10_000);
        await w.reply();
        assert.equal(w.store.get(NEXT), later);
        await w.tick(289_999);
        assert.equal(w.calls.length, 1);
        await w.tick(1);
        assert.equal(w.calls.length, 2);
        await w.reply();
        assert.equal(w.store.get(NEXT), w.now() + delay);
    }
});

test('repeated 500s cap at 900 seconds and success resets back-off', async () => {
    const w = await running();
    for (const delay of [150, 300, 600, 900, 900]) {
        const count = w.calls.length;
        await w.reply('', 500);
        assert.equal(w.store.get(NEXT), w.now() + delay * 1000);
        await w.tick(delay * 1000 - 1);
        assert.equal(w.calls.length, count);
        await w.tick(1);
        assert.equal(w.calls.length, count + 1);
    }
    await w.reply();
    assert.equal(w.store.get(NEXT), w.now() + 75_000);
    await w.tick(75_000);
    w.calls.at(-1).reject(new Error('offline'));
    await flush();
    assert.equal(w.store.get(NEXT), w.now() + 150_000);
    assert.equal(w.status().radarErrors, 6);
});

test('deadline frees the logical slot when the transport ignores abort forever', async () => {
    const w = await running();
    await w.tick(19_999);
    assert.equal(w.calls[0].signal.aborted, false);
    assert.equal(w.status().radarErrors, 0);
    await w.tick(1);
    assert.equal(w.calls[0].signal.aborted, true);
    assert.equal(w.status().radarErrors, 1);
    assert.equal(w.store.get(NEXT), w.now() + 150_000);
    await w.tick(149_999);
    assert.equal(w.calls.length, 1);
    await w.tick(1);
    assert.equal(w.calls.length, 2);
    await w.reply(feed(item(1)));
    assert.equal(w.hits.length, 1);
    assert.equal(w.timers.size, 1);
    w.radar.stop();
    assert.equal(w.timers.size, 0);
});

test('a timed-out response cannot interfere with a later poll in the same generation', async () => {
    const w = await running();
    await w.tick(170_000);
    assert.equal(w.calls.length, 2);
    const before = w.status();
    w.calls[0].reply(feed(item(1)));
    await flush();
    assert.deepEqual(w.status(), before);
    assert.equal(w.glitch.hasAlerted('1'), false);
    await w.reply(feed(item(2)));
    assert.deepEqual(w.hits.map(hit => hit.threadId), ['2']);
    assert.equal(w.timers.size, 1);
});

test('late replies after stop or restart cannot change state or cancel a new deadline', async () => {
    for (const restart of [false, true]) {
        const w = await running();
        w.radar.stop();
        assert.equal(w.timers.size, 0);
        assert.ok(w.calls[0].signal.aborted);
        if (restart) {
            w.radar.start();
            await w.tick(74_999);
            assert.equal(w.calls.length, 1);
            await w.tick(1);
            assert.equal(w.calls.length, 2);
        }
        const before = w.status(), saved = [...w.store], timers = [...w.timers.keys()];
        w.calls[0].reply(feed(item(1)));
        await flush();
        assert.deepEqual(w.status(), before);
        assert.deepEqual([...w.store], saved);
        assert.deepEqual([...w.timers.keys()], timers);
        assert.equal(w.glitch.hasAlerted('1'), false);
        assert.equal(w.hits.length, 0);
        if (restart) {
            await w.reply(feed(item(2)));
            assert.deepEqual(w.hits.map(hit => hit.threadId), ['2']);
        }
    }
});

test('fallback interleaves claims, checks ownership after jitter and deduplicates across cycles', async () => {
    const w = world({ locks: null });
    // Both tabs see the old snapshot before either observes the other's write.
    const stale = { get: key => key === LEASE && w.now() === startTime ? undefined : w.store.get(key),
        set: (key, value) => w.store.set(key, value) };
    const a = w.tab(), b = w.tab(enabled, { store: stale });
    a.radar.start();
    assert.equal(w.store.get(LEASE).tabId, 'tab-1');
    b.radar.start();
    assert.equal(w.store.get(LEASE).tabId, 'tab-2');
    await w.tick(149);
    assert.equal(w.calls.length, 0);
    for (let i = 0; i < 5; i++) {
        const count = w.calls.length;
        await w.tick(i ? 75_000 : 1);
        const cycle = w.calls.slice(count);
        assert.ok(cycle.length >= 1 && cycle.length <= 2);
        for (const call of cycle) call.reply(feed(item(1)));
        await flush();
        assert.equal(a.status().radarLeader, false);
        assert.equal(b.status().radarLeader, true);
    }
    assert.equal(a.hits.length, 0);
    assert.equal(b.hits.length, 1);
    a.radar.stop();
    b.radar.stop();
    assert.equal(w.timers.size, 0);
    assert.equal(w.store.get(LEASE).tabId, 'tab-2');
});

test('an expired owner stopping cannot erase a newer lease or allow a third takeover', async () => {
    const store = new Map();
    // Freeze the first tab's timers, as in a suspended page.
    const frozen = world({ locks: null, store });
    const a = frozen.tab(enabled, { tabId: 'first' });
    a.radar.start();
    await frozen.tick(150);
    await frozen.reply();
    assert.equal(store.get(LEASE).expiresAt, startTime + 225_000);
    const w = world({ locks: null, store, time: startTime + 225_000 });
    const b = w.tab(), c = w.tab();
    b.radar.start();
    const lease = { ...store.get(LEASE) };
    assert.equal(lease.tabId, 'tab-1');
    a.radar.stop();
    assert.equal(frozen.timers.size, 0);
    assert.deepEqual({ ...store.get(LEASE) }, lease);
    c.radar.start();
    await w.tick(150);
    assert.equal(w.calls.length, 1);
    assert.equal(b.status().radarLeader, true);
    assert.equal(c.status().radarLeader, false);
    assert.equal(store.get(LEASE).tabId, lease.tabId);
});

test('fallback renews even during back-off and stop cancels a pending claim without deleting it', async () => {
    const w = world({ locks: null });
    const a = w.tab(), b = w.tab();
    a.radar.start();
    a.radar.stop();
    assert.equal(w.timers.size, 0);
    assert.equal(w.store.get(LEASE).tabId, 'tab-1');
    a.radar.start();
    b.radar.start();
    await w.tick(150);
    await w.reply('', 429);
    await w.tick(225_000);
    assert.equal(w.store.get(LEASE).tabId, 'tab-1');
    assert.ok(w.store.get(LEASE).expiresAt > w.now());
    assert.equal(w.calls.length, 1);
    await w.tick(75_000);
    assert.equal(w.calls.length, 2);
    a.radar.stop();
    b.radar.stop();
    assert.ok(w.calls[1].signal.aborted);
    assert.equal(w.timers.size, 0);
});

test('fallback with blocked storage cannot confirm a lease and waits before retrying', async () => {
    const w = world({ locks: null });
    let writes = 0;
    const t = w.tab(enabled, { store: { get() {}, set() { writes++; } } });
    t.radar.start();
    await w.tick(75_000);
    assert.equal(writes, 1);
    assert.equal(w.calls.length, 0);
    assert.equal(t.status().radarLeader, false);
    t.radar.stop();
    assert.equal(w.timers.size, 0);
});

test('queued and in-flight work rechecks the live switches even without a settings event', async () => {
    const settings = { ...enabled };
    const w = world();
    const a = w.tab(settings), b = w.tab(settings);
    a.radar.start();
    b.radar.start();
    await flush();
    settings.radarEnabled = false;
    await w.reply(feed(item(1)));
    assert.equal(a.hits.length, 0);
    assert.equal(w.calls.length, 1);
    assert.equal(w.timers.size, 0);
    assert.equal(w.locks.holder, null);
});

test('start and sync require both switches, and repeated sync cannot start a second timer', async () => {
    for (const glitchAlerts of [false, true]) {
        for (const radarEnabled of [false, true]) {
            const w = world();
            const settings = { glitchAlerts, radarEnabled };
            const t = w.tab(settings);
            const on = glitchAlerts && radarEnabled;
            assert.equal(t.modules.ConstantsModule.DEFAULTS.radarEnabled, false);
            assert.equal(t.radar.shouldStart(settings), on);
            t.radar.start();
            t.sync(settings);
            t.sync(settings);
            await flush();
            assert.equal(w.timers.size, Number(on));
            assert.equal(w.calls.length, Number(on));
            assert.equal(w.locks.queue.length, 0);
            assert.equal(Boolean(w.locks.holder), on);
            t.sync({ ...enabled, glitchAlerts: false });
            await flush();
            assert.equal(w.timers.size, 0);
            assert.equal(w.locks.holder, null);
        }
    }
    const w = world({ locks: null });
    const t = w.tab({});
    t.radar.start();
    assert.equal(w.store.has(LEASE), false);
    t.sync(enabled);
    t.sync(enabled);
    assert.equal(w.timers.size, 1);
    t.sync({ ...enabled, radarEnabled: false });
    assert.equal(w.timers.size, 0);
});

test('literal markup reaches notify and the default toast, with price, length and warning format', async () => {
    const title = '<img src=x onerror=alert(1)>';
    const settings = { ...enabled, glitchKeywords: watch('img', 'glitch') };
    const xml = feed(item(1, title), item(2, 'Glitch $9 ' + 'a'.repeat(60)));
    const w = await running(settings);
    await w.reply(xml);
    assert.equal(w.hits[0].title, title);
    const defaults = await running(settings, { notify: undefined });
    await defaults.reply(xml);
    assert.deepEqual(defaults.toasts, [
        ['Radar: ' + title + ' — price?', 'warning', 10_000],
        ['Radar: Glitch $9 ' + 'a'.repeat(50) + ' — $9.00', 'success', 10_000]
    ]);
    const { beforeInit } = readSource();
    const radar = beforeInit.slice(beforeInit.indexOf('function RadarModule('), beforeInit.indexOf('function SortingModule('));
    const toast = beforeInit.slice(beforeInit.indexOf('const ToastModule ='), beforeInit.indexOf('const ConstantsModule ='));
    assert.match(radar, /ToastModule\.show/);
    assert.doesNotMatch(radar, /innerHTML|outerHTML|insertAdjacentHTML/);
    assert.match(toast, /toast\.textContent\s*=\s*message/);
});

test('browser defaults use the same-origin feed, XML parser, Web Locks and both storage backends', async () => {
    const w = world();
    const local = new Map();
    const requests = [], parsed = [];
    const t = w.tab(enabled, { fetchText: undefined, store: undefined, parseXml: undefined, locks: undefined }, {
        navigator: { locks: w.locks },
        localStorage: { getItem: key => local.get(key), setItem: (key, value) => local.set(key, value) },
        DOMParser: class {
            parseFromString(text, type) {
                parsed.push(type);
                return parseXml(text);
            }
        },
        fetch: async (url, options) => {
            requests.push({ url, options, reserved: w.store.get(NEXT) });
            return { ok: true, status: 200, headers: new Map([['content-type', 'application/xml']]),
                text: async () => feed(item(1)) };
        }
    });
    t.sync(enabled);
    await flush();
    assert.equal(requests.length, 1);
    const [{ url, options, reserved }] = requests;
    assert.equal(url, feedPath);
    assert.equal(options.credentials, 'same-origin');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(JSON.parse(reserved), w.now() + 75_000);
    assert.equal(w.locks.holder.name, 'sdPlus-radar-leader');
    assert.deepEqual(parsed, ['application/xml']);
    assert.equal(t.hits.length, 1);
    for (const key of [LAST, NEXT]) {
        assert.ok(local.has(key));
        assert.equal(local.get(key), w.store.get(key));
    }
    t.radar.stop();
    w.store.clear();
    t.radar.start();
    await w.tick(74_999);
    assert.equal(requests.length, 1);
    await w.tick(1);
    assert.equal(requests.length, 2);
});

test('a hidden tab never fetches, hands the lock to a visible waiter and resumes when shown', async () => {
    const w = world();
    let aVisible = false;
    const a = w.tab(enabled, { isVisible: () => aVisible }), b = w.tab();
    a.radar.start();
    assert.equal(w.locks.queue.length, 0);
    a.sync(enabled);
    await w.tick(900_000);
    assert.equal(a.radar.shouldStart(enabled), true);
    assert.equal(w.calls.length, 0);
    assert.equal(w.locks.holder, null);

    aVisible = true;
    a.sync(enabled);
    b.sync(enabled);
    await flush();
    assert.equal(a.status().radarLeader, true);
    await w.reply();
    const until = w.store.get(NEXT);
    aVisible = false;
    a.sync(enabled);
    await w.tick(until - w.now() - 1);
    assert.equal(a.status().radarLeader, false);
    assert.equal(b.status().radarLeader, true);
    assert.equal(w.calls.length, 1);
    await w.tick(1);
    assert.equal(w.calls.length, 2);
    await w.reply();
    assert.equal(b.status().radarPolls, 1);

    b.radar.stop();
    aVisible = true;
    a.sync(enabled);
    await w.tick(75_000);
    assert.equal(w.calls.length, 3);
    await w.reply();
    assert.equal(a.status().radarPolls, 2);

    // Without a visibilitychange event, the poll itself still notices.
    aVisible = false;
    await w.tick(75_000);
    assert.equal(w.calls.length, 3);
    assert.equal(w.timers.size, 0);
    assert.equal(w.locks.holder, null);
});

test('back-off keeps growing when the tab is hidden and shown between failures', async () => {
    let visible = true;
    const w = await running(enabled, { isVisible: () => visible });
    for (const delay of [150, 300, 600, 900]) {
        await w.reply('', 500);
        assert.equal(w.store.get(NEXT), w.now() + delay * 1000);
        for (visible of [false, true]) w.sync(enabled);
        const count = w.calls.length;
        await w.tick(delay * 1000 - 1);
        assert.equal(w.calls.length, count);
        await w.tick(1);
        assert.equal(w.calls.length, count + 1);
    }
    await w.reply();
    assert.equal(w.store.get(NEXT), w.now() + 75_000);
});

test('a burst marks only the toasts that fit and shows the rest on later polls, once each', async () => {
    const w = world();
    const page = fakePage(w);
    const t = w.tab(enabled, { notify: undefined }, page.globals);
    t.sync(enabled);
    await flush();
    const ids = Array.from({ length: 14 }, (_, i) => String(i + 1));
    const xml = feed(...ids.map(id => item(id, 'Glitch $' + id)));
    // One on screen plus five queued fit per poll.
    for (const marked of [6, 12, 14, 14]) {
        await w.reply(xml);
        assert.deepEqual(ids.filter(id => t.glitch.hasAlerted(id)), ids.slice(0, marked));
        assert.equal(t.status().radarHits, marked);
        await w.tick(75_000);
    }
    assert.deepEqual(page.shown, ids.map(id => 'Radar: Glitch $' + id + ' — $' + id + '.00'));
    assert.equal(t.status().radarErrors, 0);
});

test('queued toasts wait while the tab is hidden, with one listener, then show in order', async () => {
    const w = world();
    const page = fakePage(w);
    const { show } = w.tab(enabled, {}, page.globals).modules.ToastModule;
    assert.equal(show('one'), true);
    show('two');
    page.setVisibility('hidden');
    await w.tick(60_000);
    assert.deepEqual(page.shown, ['one']);
    assert.equal(w.timers.size, 0);
    for (const text of ['three', 'four', 'five', 'six']) assert.equal(show(text), true);
    assert.equal(show('dropped'), false);
    await w.tick(60_000);
    assert.deepEqual(page.shown, ['one']);
    page.setVisibility('visible');
    assert.deepEqual(page.shown, ['one', 'two']);
    await w.tick(3_300);
    page.setVisibility('hidden');
    await w.tick(60_000);
    assert.deepEqual(page.shown, ['one', 'two', 'three']);
    page.setVisibility('visible');
    await w.tick(60_000);
    assert.deepEqual(page.shown, ['one', 'two', 'three', 'four', 'five', 'six']);
    assert.equal(page.listeners.length, 1);

    delete page.document.visibilityState;
    show('no visibilityState');
    assert.equal(page.shown.at(-1), 'no visibilityState');
});

test('a throwing or refusing notify leaves only that hit unmarked, and the next poll retries it', async () => {
    const attempts = [];
    const failures = [() => { throw new Error('toast broke'); }, () => false];
    const w = await running(enabled, { notify({ threadId }) {
        attempts.push(threadId);
        if (threadId === '1' && failures.length) return failures.shift()();
    } });
    const xml = feed(item(1), item(2), item(3));
    for (const marked of [false, false, true, true]) {
        await w.reply(xml);
        assert.equal(w.glitch.hasAlerted('1'), marked);
        assert.ok(w.glitch.hasAlerted('2') && w.glitch.hasAlerted('3'));
        assert.equal(w.status().radarHits, marked ? 3 : 2);
        assert.equal(w.store.get(NEXT), w.now() + 75_000);
        await w.tick(75_000);
    }
    assert.deepEqual(attempts, ['1', '2', '3', '1', '1']);
    assert.equal(w.status().radarErrors, 0);
    assert.equal(w.modules.logs.filter(([level]) => level === 'warn').length, 1);
});

test('a switch turned off in storage stops this tab, while unreadable storage does not', async () => {
    const MASTER = 'sdPlus_settings_master';
    for (const key of ['glitchAlerts', 'radarEnabled']) {
        const w = world();
        w.store.set(MASTER, JSON.stringify(enabled));
        const t = w.tab();
        t.context.settings = t.modules.SettingsModule();
        t.context.settings.loadSettings();
        t.radar.start();
        await flush();
        for (const unreadable of ['{broken', '[]', undefined]) {
            w.store.set(MASTER, unreadable);
            const count = w.calls.length;
            await w.reply();
            await w.tick(75_000);
            assert.equal(w.calls.length, count + 1);
        }
        await w.reply();
        w.store.set(MASTER, JSON.stringify({ ...enabled, [key]: false }));
        await w.tick(75_000);
        assert.equal(w.calls.length, 4);
        assert.equal(w.timers.size, 0);
        assert.equal(w.locks.holder, null);
        assert.equal(t.context.settings.getSettings()[key], true);
    }
});

test('a tab with stale settings follows the saved switches when shown, but a local off stops at once', async () => {
    const MASTER = 'sdPlus_settings_master';
    for (const locks of [fakeLocks(), null]) {
        const w = world({ locks });
        const save = settings => w.store.set(MASTER, JSON.stringify(settings));
        let visible = true;
        save({ ...enabled, radarEnabled: false });
        const t = w.tab(enabled, { isVisible: () => visible });
        t.context.settings = t.modules.SettingsModule();
        t.context.settings.loadSettings();
        const show = value => { visible = value; t.radar.resync(); };
        show(true);
        await w.tick(1_000);
        assert.equal(w.calls.length, 0);

        show(false);
        save(enabled); // switched on in another tab
        show(true);
        await w.tick(1_000);
        assert.equal(w.calls.length, 1);
        await w.reply(feed(item(1)));
        assert.equal(t.hits.length, 1);
        assert.equal(t.context.settings.getSettings().radarEnabled, false);

        show(false);
        await flush();
        assert.equal(w.timers.size, 0);
        show(true);
        await w.tick(75_000);
        assert.equal(w.calls.length, 2);

        // Switched off here: stop now, even if saving that failed.
        t.radar.sync({ ...enabled, radarEnabled: false });
        await flush();
        assert.ok(w.calls[1].signal.aborted);
        assert.equal(w.timers.size, 0);

        // Switched on here but not saved: the saved "off" still wins.
        save({ ...enabled, radarEnabled: false });
        t.radar.sync(Object.assign(t.context.settings.getSettings(), enabled));
        await w.tick(900_000);
        assert.equal(w.calls.length, 2);
        assert.equal(w.timers.size, 0);
    }
});

test('readStored validates what is in storage and changes nothing', () => {
    const MASTER = 'sdPlus_settings_master';
    const store = new Map([[MASTER, JSON.stringify(enabled)]]);
    let writes = 0, local = null;
    const { SettingsModule } = loadModules({ store, globals: {
        GM_setValue: () => writes++,
        localStorage: { getItem: key => key === MASTER ? local : null, setItem: () => writes++ }
    } });
    const settings = SettingsModule();
    settings.loadSettings();
    const live = settings.getSettings();
    live.minPrice = '5'; // unsaved edit
    const before = JSON.stringify(live);
    const read = (...keys) => { const value = settings.readStored(keys); return value && { ...value }; };

    store.set(MASTER, JSON.stringify({ glitchAlerts: 'yes', radarEnabled: true, sortBy: 'rating' }));
    assert.deepEqual(read('glitchAlerts', 'radarEnabled'), { glitchAlerts: false, radarEnabled: true });
    for (const bad of ['{broken', '[]', '7']) {
        store.set(MASTER, bad);
        assert.equal(read('radarEnabled'), null);
    }
    store.delete(MASTER);
    assert.equal(read('radarEnabled'), null);
    local = JSON.stringify({ ...enabled, sortBy: 'rating' });
    assert.deepEqual(read('radarEnabled', 'sortBy'), { radarEnabled: true, sortBy: 'rating' });

    assert.equal(settings.getSettings(), live);
    assert.equal(JSON.stringify(live), before);
    assert.equal(writes, 0);
    // An altered snapshot would make the stale sortBy look like a local edit here.
    settings.refreshSettings();
    assert.equal(live.sortBy, 'rating');
    assert.equal(live.minPrice, '5');
});

test('radarSkipped counts identity problems and nothing else', async () => {
    const w = await running();
    await w.reply(feed(
        item(1, undefined, '', NaN), item(2, undefined, '', startTime - 1_801_000),
        item(3, undefined, '', startTime + 301_000), item(4, 'No keyword $5'),
        item(5, 'DeWalt with no price'), item(6, 'Clearance $5')
    ));
    assert.equal(w.status().radarSkipped, 0);
    await w.tick(75_000);
    await w.reply(feed(
        item(1).replace('thread-1', 'thread-2'), item(2).replace(/<guid>.*<\/guid>/, ''),
        item(3).replace('thread-3', 'post-3'), item(4).replace(/<link>.*<\/link>/, ''),
        item(5, undefined, '', NaN).replace('/f/5-', '/f/x-')
    ));
    assert.equal(w.status().radarSkipped, 5);
    assert.equal(w.hits.length, 0);
});

test('a failed lock request falls back to the lease for the rest of the page', async () => {
    for (const request of [() => Promise.reject(new Error('denied')), () => { throw new Error('denied'); }]) {
        let requests = 0;
        const w = world({ locks: { request() { requests++; return request(); } } });
        const t = w.tab();
        t.radar.start();
        await w.tick(150);
        assert.equal(w.store.get(LEASE).tabId, 'tab-1');
        assert.equal(t.status().radarLeader, true);
        assert.equal(w.calls.length, 1);
        await w.reply();
        await w.tick(75_000);
        assert.equal(w.calls.length, 2);
        assert.equal(w.store.get(LEASE).expiresAt, w.now() + 225_000);
        t.radar.stop();
        t.radar.start();
        await w.tick(75_000);
        assert.equal(w.calls.length, 3);
        assert.equal(requests, 1);
        assert.equal(t.modules.logs.filter(([level]) => level === 'warn').length, 1);
    }
    const w = await running();
    const waiter = w.tab();
    waiter.radar.start();
    waiter.radar.stop();
    waiter.radar.start();
    await flush();
    assert.equal(w.store.has(LEASE), false);
    assert.equal(w.locks.queue.length, 1);
    assert.equal(waiter.modules.logs.filter(([level]) => level === 'warn').length, 0);
});

test('reference prices accept "price" and a colon, and derive a discount when none is stated', async () => {
    const derived = (current, original) => Math.round((1 - current / original) * 100);
    const cases = [
        ['$50 MSRP: $200', '', 50, 200, 75], ['$50 Reg. Price $200', '', 50, 200, 75],
        ['List Price: $89 now $40', '', 40, 89, derived(40, 89)], ['was: $50 now $20', '', 20, 50, 60],
        ['$20', 'List Price: $80', 20, 80, 75], ['MSRP: $49.9 now $12', '', 12, NaN, NaN],
        ['was $200, now $49', '', 49, 200, 76], ['was $200, now $49, 10% off', '80% off', 49, 200, 10],
        ['was $200, now $49', '15% off', 49, 200, 15], ['$60 was $50', '', 60, 50, NaN],
        ['was $50 now $50', '', 50, 50, NaN], ['price $30', '', 30, NaN, NaN], ['MSRP: $90', '', NaN, 90, NaN]
    ];
    assert.equal(derived(49, 200), 76);
    const w = await running();
    await w.reply(feed(...cases.map(([title, description], i) => item(i, 'Glitch ' + title, description))));
    assert.deepEqual(w.evaluations.map(({ el }) => [el.currentPrice, el.originalPrice, el.percent]),
        cases.map(row => row.slice(2)));

    const b = await running();
    await b.reply(feed(item(1, 'DeWalt was $200, now $49'), item(2, 'DeWalt was $200, now $49, 10% off')));
    assert.deepEqual(b.hits.map(hit => [hit.threadId, hit.verdict.tier]), [['1', 'B']]);
});

test('repeated 429s double from 300 seconds to the 900 second cap', async () => {
    const w = await running();
    for (const delay of [300, 600, 900, 900]) {
        await w.reply('', 429);
        assert.equal(w.store.get(NEXT), w.now() + delay * 1000);
        await w.tick(delay * 1000);
    }
    assert.equal(w.calls.length, 5);
});

test('a stored cooldown exactly 900 seconds ahead is honored', async () => {
    const w = world();
    w.store.set(NEXT, startTime + 900_000);
    w.tab().radar.start();
    await w.tick(899_999);
    assert.equal(w.calls.length, 0);
    await w.tick(1);
    assert.equal(w.calls.length, 1);
});

test('fallback tabs that both fetch in one cycle still notify at most once each', async () => {
    const w = world({ locks: null });
    // Each tab sees its own writes at once and the other tab's 500 ms later.
    const views = [new Map(), new Map()];
    const [a, b] = views.map((own, i) => w.tab(enabled, { store: {
        get: key => own.get(key),
        set(key, value) {
            own.set(key, value);
            w.setTimer(() => views[1 - i].set(key, value), 500);
        }
    } }));
    a.radar.start();
    b.radar.start();
    const counts = [];
    for (let i = 0; i < 8; i++) {
        const seen = w.calls.length;
        await w.tick(i ? 75_000 : 150);
        const cycle = w.calls.slice(seen);
        counts.push(cycle.length);
        for (const call of cycle) call.reply(feed(item(1)));
        await flush();
    }
    assert.equal(counts[0], 2);
    assert.ok(counts.every(count => count <= 2), String(counts));
    assert.ok(a.status().radarPolls > 1 && b.status().radarPolls > 1);
    assert.ok(a.hits.length <= 1 && b.hits.length <= 1);
    assert.ok(a.hits.length + b.hits.length >= 1);
});

test('menu, startup, settings changes and page lifecycle are wired to radar', () => {
    const { beforeInit, fromInit } = readSource();
    assert.match(beforeInit, /data-setting="glitchAlerts".*\n.*Background Deal Radar.*data-setting="radarEnabled".*sd-switch-input/);
    assert.match(fromInit, /context\.settings\.loadSettings\(\);[\s\S]*?const radar = RadarModule\(context\);\s*radar\.sync\(context\.settings\.getSettings\(\)\);/);
    const handler = fromInit.match(/context\.eventBus\.on\('settingsChanged', \(\{ key \}\) => \{([\s\S]*?)\n\s*\}\);/);
    assert.ok(handler);
    assert.match(handler[1], /if \(key === 'glitchAlerts' \|\| key === 'radarEnabled' \|\| key === 'all'\) \{\s*radar\.sync\(context\.settings\.getSettings\(\)\);/);
    assert.match(fromInit, /document\.addEventListener\('visibilitychange', \(\) => radar\.resync\(\)\);/);
    assert.match(fromInit, /addEventListener\('pagehide', \(\) => radar\.stop\(\)\)/);
    assert.match(fromInit, /addEventListener\('pageshow', event => \{\s*if \(event\.persisted\) radar\.resync\(\);\s*\}\)/);
});
