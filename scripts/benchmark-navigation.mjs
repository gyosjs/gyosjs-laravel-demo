import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '@playwright/test';
import { build } from 'vite';

const demo = fileURLToPath(new URL('../', import.meta.url));
const core = path.resolve(process.argv[2] || path.join(demo, '../Gyosjs'));
const output = path.resolve(process.argv[3] || path.join(demo, 'test-results/navigation.json'));
const samples = Number(process.env.BENCH_SAMPLES || 5);
assert(Number.isInteger(samples) && samples > 0);
const php = process.env.PHP_BINARY || 'php';
const modes = ['native', 'published', 'candidate'];
const installedProbe = process.env.BENCH_PROBE === 'installed-mutation';
const profiles = { local: { latency: 0, cpu: 1 }, constrained: { latency: 80, cpu: 4 } };
const temp = await mkdtemp(path.join(os.tmpdir(), 'gyos-inventory-'));
const env = { ...process.env, APP_ENV: 'testing', APP_DEBUG: 'false',
    APP_KEY: 'base64:' + randomBytes(32).toString('base64'), APP_CONFIG_CACHE: path.join(temp, 'config.php'),
    DB_CONNECTION: 'sqlite', DB_DATABASE: path.join(temp, 'inventory.sqlite'), DB_URL: '',
    SESSION_DRIVER: 'database', SESSION_DOMAIN: '', SESSION_SECURE_COOKIE: 'false', CACHE_STORE: 'array',
    BENCH_TEMP: temp, BENCH_PUBLIC: path.join(demo, 'public') };
const report = { profiles, samples, rows: [], retention: [] };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const now = () => performance.timeOrigin + performance.now();
let origin, browser, server, stopped;

async function start() {
    assert(!existsSync(path.join(demo, 'public/hot')), 'Stop Inventory Vite HMR before measuring production assets.');
    const manifest = JSON.parse(await readFile(path.join(demo, 'public/build/manifest.json')));
    env.BENCH_ENTRY = '/build/' + manifest['resources/js/app.js'].file;
    const published = path.join(demo, 'node_modules/gyosjs');
    report.release = JSON.parse(await readFile(path.join(published, 'package.json'))).version;
    report.runtimeSha256 = {};
    const builds = installedProbe ? [['published', published]] : [['published', published], ['candidate', core]];
    for (const [mode, root] of builds) {
        const runtime = path.join(root, 'dist/gyos.csp.auto.esm.js');
        report.runtimeSha256[mode] = sha(await readFile(runtime));
        if (installedProbe) continue;
        const bundle = await build({ root: demo, configFile: false, logLevel: 'error', publicDir: false,
            resolve: { alias: { 'gyosjs/csp/auto': runtime, 'gyosjs/styles.css': path.join(root, 'dist/gyos.css') } },
            build: { write: false, rollupOptions: { input: path.join(demo, 'resources/js/app.js') } } });
        await writeFile(path.join(temp, mode + '.js'), bundle.output.find(file => file.isEntry).code);
    }
    await writeFile(path.join(temp, 'native.js'), '// Server-rendered Inventory, browser navigation.\n');
    await writeFile(env.DB_DATABASE, '');
    execFileSync(php, ['artisan', 'migrate', '--force', '--no-interaction'], { cwd: demo, env });
    // Serve the same Laravel routes and production assets. Only the selected app entry changes.
    await writeFile(path.join(temp, 'router.php'), `<?php
$p = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
if ($p === getenv('BENCH_ENTRY') && !getenv('BENCH_INSTALLED')) {
    $mode = $_COOKIE['bench_mode'] ?? 'native';
    if (!in_array($mode, ['native','published','candidate'], true)) { http_response_code(400); return; }
    header('Content-Type: application/javascript'); header('Cache-Control: private, no-cache'); header('Vary: Cookie');
    readfile(getenv('BENCH_TEMP').'/'.$mode.'.js'); return;
}
if (str_starts_with($p, '/build/') || $p === '/favicon.ico') return false;
require getenv('BENCH_PUBLIC').'/index.php';
`);
    const portProbe = createServer();
    portProbe.listen(0, '127.0.0.1');
    await once(portProbe, 'listening');
    const port = portProbe.address().port;
    await new Promise(resolve => portProbe.close(resolve));
    origin = 'http://127.0.0.1:' + port;
    server = spawn(php, ['-S', '127.0.0.1:' + port, '-t', env.BENCH_PUBLIC, path.join(temp, 'router.php')],
        { cwd: demo, env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    server.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2048); });
    stopped = once(server, 'exit');
    for (let i = 0; i < 100; i++) {
        if (server.exitCode !== null) throw Error(stderr);
        if ((await fetch(origin + '/up').catch(() => null))?.ok) break;
        if (i === 99) throw Error('Inventory did not start: ' + stderr);
        await delay(100);
    }
    browser = await chromium.launch({ channel: process.env.BENCH_BROWSER || 'chrome',
        ignoreDefaultArgs: ['--disable-back-forward-cache'] });
    report.host = { browser: browser.version(), os: os.platform() + ' ' + os.release(),
        cpu: os.cpus()[0].model, node: process.version, php: execFileSync(php, ['-r','echo PHP_VERSION;']).toString() };
}

async function setup(mode, profile) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.addCookies([{ name: 'bench_mode', value: mode, url: origin }]);
    // Start the clock on activation. Across real document loads sessionStorage carries the time origin.
    await context.addInitScript(() => {
        const clock = () => performance.timeOrigin + performance.now();
        window.bench = { hovers: [], commits: [], restored: false };
        window.addEventListener('pageshow', e => { window.bench.restored = e.persisted; });
        document.addEventListener('mouseover', e => {
            const link = e.target.closest?.('a[g-preload]');
            if (link) window.bench.hovers.push({ url: link.pathname, time: clock() });
        }, true);
        function check() {
            const start = Number(sessionStorage.getItem('bench-start'));
            if (!start) return;
            const card = document.querySelector('.product-card');
            if (location.pathname === '/products' && card && Number(getComputedStyle(card).opacity) >= .95) {
                sessionStorage.setItem('bench-ready', String(clock() - start));
                sessionStorage.removeItem('bench-start');
            } else requestAnimationFrame(check);
        }
        document.addEventListener('click', e => {
            if (e.target.closest?.('nav a')?.pathname !== '/products') return;
            sessionStorage.removeItem('bench-ready');
            sessionStorage.setItem('bench-start', String(clock()));
            requestAnimationFrame(check);
        }, true);
        if (sessionStorage.getItem('bench-start')) requestAnimationFrame(check);
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: profile.latency,
        downloadThroughput: -1, uploadThroughput: -1 });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: profile.cpu });
    const requests = [], errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', req => {
        if (['document','fetch','xhr'].includes(req.resourceType())) requests.push({
            path: new URL(req.url()).pathname, time: now(), method: req.method(), type: req.resourceType() });
    });
    return { context, page, cdp, requests, errors };
}

async function sample(mode, profile, iteration) {
    const { context, page, requests, errors } = await setup(mode, profiles[profile]);
    try {
        await page.goto(origin + '/stocktake');
        const nav = suffix => page.locator(`nav a[href$="${suffix}"]`);
        const stock = page.locator('.stocktake-row');
        await stock.first().waitFor();
        const ids = await stock.evaluateAll(rows => rows.map(r => r.dataset.productId));
        assert.equal(await page.evaluate(() => !!window.Gyos), mode !== 'native');
        if (mode !== 'native') await page.evaluate(() => {
            let start;
            window.Gyos.onBeforeSwap(() => { start = performance.now(); });
            window.Gyos.onAfterNavigate((_, ctx) => window.bench.commits.push({
                path: new URL(ctx.url).pathname, ms: performance.now() - start }));
        });
        const row = { mode, profile, iteration, visits: {} };
        for (const name of ['cold', 'warm', 'preloaded']) {
            if (name !== 'cold') {
                await nav('/stocktake').press('Enter');
                await stock.first().waitFor();
            }
            const before = requests.length;
            const products = nav('/products');
            if (name === 'preloaded') {
                const warm = mode === 'native' ? Promise.resolve() :
                    page.waitForResponse(r => new URL(r.url()).pathname === '/products' && r.request().resourceType() === 'fetch').then(r => r.finished());
                await Promise.all([warm, products.hover()]);
                await products.click();
            } else await products.press('Enter');
            await page.waitForFunction(() => location.pathname === '/products' && sessionStorage.getItem('bench-ready'));
            const visit = await page.evaluate(() => ({
                readyMs: Math.round(Number(sessionStorage.getItem('bench-ready'))),
                swapToAfterMs: window.bench.commits.filter(c => c.path === '/products').at(-1)?.ms ?? null }));
            await delay(300);
            visit.gets = requests.slice(before).filter(r => r.method === 'GET' && r.path === '/products').length;
            row.visits[name] = visit;
        }
        const id = await page.locator('.product-card').evaluateAll((cards, eligible) =>
            cards.find(c => eligible.includes(c.dataset.productId))?.dataset.productId, ids);
        assert(id, 'Products and Stocktake need a shared seeded product.');
        const card = page.locator(`.product-card[data-product-id="${id}"]`);
        const displayed = async () => parseInt(await card.locator('.product-card-meta span').last().textContent(), 10);
        const old = await displayed();
        const quick = card.getByText('Quick view');
        const quickUrl = await quick.getAttribute('href');
        const quickStart = requests.length;
        await quick.press('Enter');
        await page.locator('.modal').waitFor();
        row.quickViewGets = requests.slice(quickStart).filter(r => r.path === new URL(quickUrl).pathname).length;
        if (mode === 'native') {
            await page.goBack({ waitUntil: 'commit' });
            await card.waitFor();
        } else {
            await page.getByRole('button', { name: 'Close modal' }).click();
            await page.locator('.modal-overlay').waitFor({ state: 'hidden' });
            // Controlled hover probe: retain the trigger under the pointer during a partial swap.
            // The production link does not opt into preload and its modal normally covers the pointer.
            await page.locator('#modal-shell').evaluate(el => { el.hidden = true; });
            await quick.evaluate(el => el.setAttribute('g-preload', ''));
            await page.mouse.move(0, 0);
            const start = requests.length;
            await Promise.all([page.waitForResponse(quickUrl).then(r => r.finished()), quick.hover()]);
            const mark = await page.evaluate(() => window.bench.commits.length);
            await quick.click();
            await page.waitForFunction(n => window.bench.commits.length > n, mark);
            await delay(750);
            row.partialHover = {
                requestsMs: requests.slice(start).filter(r => r.path === new URL(quickUrl).pathname).map(r => Math.round(r.time - requests[start].time)),
                hoversMs: await page.evaluate(url => {
                    const ev = window.bench.hovers.filter(h => h.url === url);
                    return ev.map(h => Math.round(h.time - ev[0].time));
                }, new URL(quickUrl).pathname)
            };
            await quick.evaluate(el => el.removeAttribute('g-preload'));
        }
        await page.mouse.move(0, 0);
        const scroll = await page.evaluate(() => ({ y: scrollY, focus: document.activeElement?.tagName }));
        await nav('/stocktake').press('Enter');
        const input = page.locator('#count-' + id);
        await input.waitFor();
        assert.equal(Number(await input.inputValue()), old);
        await input.fill(String(old + 1));
        await page.getByRole('button', { name: 'Save stocktake' }).first().press('Enter');
        await page.getByText('Stocktake saved.', { exact: false }).first().waitFor();
        // Verify the committed number independently of browser caches and snapshots.
        const response = await context.request.get(quickUrl);
        assert(response.ok());
        assert((await response.text()).includes('· ' + (old + 1) + ' units'));
        const beforeBack = requests.length;
        const backStart = now();
        for (let i = 0; i < 4 && new URL(page.url()).pathname !== '/products'; i++) {
            await page.goBack({ waitUntil: 'commit' });
            await page.waitForFunction(() => location.pathname === '/products' ?
                !!document.querySelector('.product-card') : !!document.querySelector('.stocktake-row'));
        }
        await card.waitFor();
        row.back = { old, server: old + 1, visible: await displayed(), elapsedMs: Math.round(now() - backStart),
            productGets: requests.slice(beforeBack).filter(r => r.path === '/products').length,
            before: scroll, after: await page.evaluate(() => ({ y: scrollY, focus: document.activeElement?.tagName, bfcache: window.bench.restored })) };
        assert.deepEqual(errors, []);
        return row;
    } finally { await context.close(); }
}

// Hover warms Products, then a committed stocktake changes what that URL should render.
async function preloadAcrossSave(mode, iteration) {
    const { context, page, requests, errors } = await setup(mode, profiles.local);
    try {
        await page.goto(origin + '/stocktake');
        if (installedProbe) assert.equal(await page.evaluate(() => window.Gyos?.version), report.release);
        const products = page.locator('nav a[href$="/products"]');
        const list = await context.request.get(origin + '/products');
        assert(list.ok());
        const ids = Array.from((await list.text()).matchAll(/data-product-id="(\d+)"/g), m => m[1]);
        const target = await page.locator('.stocktake-row').evaluateAll((rows, ids) =>
            rows.find(el => ids.includes(el.dataset.productId))?.dataset.productId, ids);
        assert(target);
        const input = page.locator('#count-' + target);
        const old = Number(await input.inputValue());
        const productRequests = () => requests.filter(r => r.path === '/products' && r.method === 'GET').length;
        const initial = productRequests();
        if (mode === 'native') await products.hover();
        else await Promise.all([
            page.waitForResponse(r => new URL(r.url()).pathname === '/products').then(r => r.finished()),
            products.hover()
        ]);
        await page.mouse.move(0, 0);
        const afterHover = productRequests();
        await input.fill(String(old + 1));
        const posts = requests.length;
        await page.getByRole('button', { name: 'Save stocktake' }).first().press('Enter');
        await page.locator('.flash').filter({ hasText: 'Stocktake saved' }).waitFor();
        assert.equal(requests.slice(posts).filter(r => r.method === 'POST' && r.path === '/stocktake').length, 1);
        const server = await context.request.get(origin + '/products/' + target + '/quick-view');
        assert(server.ok() && (await server.text()).includes('\u00b7 ' + (old + 1) + ' units'));
        const beforeVisit = productRequests();
        await products.press('Enter');
        const card = page.locator(`.product-card[data-product-id="${target}"] .product-card-meta span`).last();
        const visible = parseInt(await card.textContent(), 10);
        const visitGets = productRequests() - beforeVisit;
        await page.reload();
        const reloaded = parseInt(await card.textContent(), 10);
        assert.equal(reloaded, old + 1);
        assert.deepEqual(errors, []);
        return { mode, iteration, old, server: old + 1, visible, reloaded,
            hoverGets: afterHover - initial, visitGets };
    } finally { await context.close(); }
}

async function retention(mode) {
    const { context, page, cdp, requests } = await setup(mode, profiles.local);
    try {
        await cdp.send('Performance.enable');
        async function heap() {
            await cdp.send('HeapProfiler.collectGarbage');
            return (await cdp.send('Performance.getMetrics')).metrics.find(m => m.name === 'JSHeapUsedSize').value;
        }
        await page.goto(origin + '/products');
        const start = await heap();
        for (let i = 1; i <= 30; i++) {
            const url = origin + '/products?bench_visit=' + i;
            if (mode === 'native') await page.goto(url);
            else assert.equal(await page.evaluate(async u => (await window.Gyos.navigate(u)).outcome, url), 'success');
        }
        const end = await heap();
        const beforeBack = requests.length;
        for (let n = 29; n >= 20; n--) {
            if (mode === 'native') await page.goBack({ waitUntil: 'commit' });
            else await page.evaluate(() => new Promise(resolve => {
                const off = window.Gyos.onNavigationEnd(c => { off(); resolve(c.outcome); });
                history.back();
            })).then(outcome => assert.equal(outcome, 'success'));
            assert.equal(new URL(page.url()).searchParams.get('bench_visit'), String(n));
        }
        return { mode, visits: 30, backs: 10, backGets: requests.length - beforeBack, heapBefore: start, heapAfter: end };
    } finally { await context.close(); }
}

try {
    if (installedProbe) env.BENCH_INSTALLED = '1';
    await start();
    await mkdir(path.dirname(output), { recursive: true });
    if (installedProbe) {
        const result = await preloadAcrossSave('published', 1);
        assert.equal(result.visible, result.server);
        assert.equal(result.hoverGets, 1);
        assert.equal(result.visitGets, 1);
        report.probes = [result];
        console.log(JSON.stringify({ version: report.release, ...result }));
    } else if (process.env.BENCH_PROBE === 'mutation') {
        report.probes = [];
        for (let i = 0; i < samples; i++) {
            for (const mode of modes) report.probes.push(await preloadAcrossSave(mode, i + 1));
        }
    } else {
        for (const profile of Object.keys(profiles)) {
            for (let i = 0; i < samples; i++) {
                for (let j = 0; j < modes.length; j++) {
                    const mode = modes[(i + j) % modes.length];
                    console.log('Starting', profile, mode, i + 1);
                    const row = await sample(mode, profile, i + 1);
                    report.rows.push(row);
                    console.log(profile, mode, i + 1, JSON.stringify(row.visits), 'back', row.back.visible, '/', row.back.server);
                    await writeFile(output, JSON.stringify(report, null, 2) + '\n');
                }
            }
        }
        for (const mode of modes) report.retention.push(await retention(mode));
    }
    await writeFile(output, JSON.stringify(report, null, 2) + '\n');
} finally {
    if (browser) await browser.close();
    if (server && server.exitCode === null) { server.kill(); await stopped; }
    await rm(temp, { recursive: true, force: true });
}
