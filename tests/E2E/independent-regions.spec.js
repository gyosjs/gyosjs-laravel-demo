import { expect, test } from '@playwright/test';

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { promise, resolve, reject };
}

async function holdFragment(page, url, sessionRoutes) {
    const received = deferred();
    const proceed = deferred();
    const completed = deferred();
    sessionRoutes.push(proceed.resolve);
    let firstRequest = true;
    await page.route(url, async route => {
        if (!firstRequest) return route.continue();
        firstRequest = false;
        try {
            const response = await route.fetch();
            expect(response.ok()).toBe(true);
            const body = await response.body();
            received.resolve();
            await proceed.promise;
            await route.fulfill({ response, body }).catch(error => {
                if (!/already handled|Invalid InterceptionId|Target page, context or browser has been closed/i.test(error.message)) throw error;
            });
            completed.resolve();
        } catch (error) {
            received.reject(error);
            completed.resolve();
            throw error;
        }
    });
    return {
        received: received.promise,
        async release() {
            proceed.resolve();
            await completed.promise;
        },
    };
}

async function openCatalog(page) {
    const response = await page.goto('/products');
    expect(response.headers()['content-security-policy']).toContain("script-src 'self' 'nonce-");
    const cards = page.locator('.product-card');
    await expect(cards).toHaveCount(12);
    const more = page.getByRole('link', { name: 'Load 12 more' });
    const quick = cards.first().getByRole('link', { name: 'Quick view' });
    return {
        cards, more, quick,
        moreUrl: await more.getAttribute('g-router-link'),
        quickUrl: await quick.getAttribute('href'),
        name: (await cards.first().locator('h3').textContent()).trim(),
    };
}

for (const clicks of [['more', 'quick'], ['quick', 'more']]) {
    for (const finishes of [['more', 'quick'], ['quick', 'more']]) {
        test(`independent regions click ${clicks.join(' then ')} and finish ${finishes.join(' then ')}`, async ({ page }) => {
            const { cards, more, quick, moreUrl, quickUrl, name } = await openCatalog(page);
            const unblocks = [];
            try {
                const held = {
                    more: await holdFragment(page, moreUrl, unblocks),
                    quick: await holdFragment(page, quickUrl, unblocks),
                };
                const buttons = { more, quick };
                const requests = [];
                const errors = [];
                page.on('request', request => {
                    if ([moreUrl, quickUrl].includes(request.url())) requests.push(request.url());
                });
                page.on('pageerror', error => errors.push(error.message));
                const initial = await page.evaluate(() => {
                    const grid = document.querySelector('#product-grid');
                    const modal = document.querySelector('#modal-shell');
                    window.catalogIdentity = { grid, modal, firstCard: grid.querySelector('.product-card') };
                    return { url: location.href, historyLength: history.length };
                });
                for (const action of clicks) {
                    await buttons[action].click();
                    await held[action].received;
                }
                await expect(more).toHaveAttribute('aria-busy', 'true');
                await expect(more).toHaveText('Loading…');
                await expect(cards).toHaveCount(12);
                const modalHeading = page.locator('#modal-shell h2');
                await expect(modalHeading).toHaveCount(0);

                await held[finishes[0]].release();
                if (finishes[0] === 'more') {
                    await expect(cards).toHaveCount(24);
                    await expect(modalHeading).toHaveCount(0);
                } else {
                    await expect(modalHeading).toHaveText(name);
                    await expect(cards).toHaveCount(12);
                }
                await held[finishes[1]].release();
                await expect(cards).toHaveCount(24);
                await expect(modalHeading).toHaveText(name);
                await expect(page.locator('#modal-shell .modal')).toHaveCount(1);
                await expect(page.getByRole('link', { name: 'Load 12 more' })).toHaveAttribute('href', /page=3$/);
                const appended = cards.nth(12);
                await page.getByRole('button', { name: 'Close modal' }).click();
                await expect(page.locator('#modal-shell .modal')).toBeHidden();
                await appended.scrollIntoViewIfNeeded();
                await expect(appended).toHaveAttribute('data-gyos-revealed', '');
                expect(requests).toEqual(clicks.map(action => action === 'more' ? moreUrl : quickUrl));
                expect(errors).toEqual([]);
                expect(await page.evaluate(() => ({
                    url:location.href, historyLength:history.length,
                    sameGrid:window.catalogIdentity.grid === document.querySelector('#product-grid'),
                    sameModal:window.catalogIdentity.modal === document.querySelector('#modal-shell'),
                    sameCard:window.catalogIdentity.firstCard === document.querySelector('.product-card'),
                }))).toEqual({ ...initial, sameGrid:true, sameModal:true, sameCard:true });
            } finally {
                unblocks.forEach(unblock => unblock());
            }
        });
    }
}

test('a newer quick view wins while an independent append is pending', async ({ page }) => {
    const { cards, more, quick, moreUrl, quickUrl } = await openCatalog(page);
    const unblocks = [];
    try {
        const earlier = await holdFragment(page, quickUrl, unblocks);
        const append = await holdFragment(page, moreUrl, unblocks);
        const replacementCard = cards.nth(1);
        const replacement = (await replacementCard.locator('h3').textContent()).trim();
        await quick.click();
        await earlier.received;
        await more.click();
        await append.received;
        await replacementCard.getByRole('link', {name:'Quick view'}).click();
        const modalHeading = page.locator('#modal-shell h2');
        await expect(modalHeading).toHaveText(replacement);
        await earlier.release();
        await append.release();
        await expect(cards).toHaveCount(24);
        await expect(modalHeading).toHaveText(replacement);
        await expect(modalHeading).toHaveCount(1);
    } finally {
        unblocks.forEach(unblock => unblock());
    }
});

for (const destination of ['filter', 'leave']) {
    test(`both delayed fragments are discarded on catalog ${destination}`, async ({ page }) => {
        const { cards, more, quick, moreUrl, quickUrl } = await openCatalog(page);
        const unblocks = [];
        try {
            const append = await holdFragment(page, moreUrl, unblocks);
            const modal = await holdFragment(page, quickUrl, unblocks);
            await more.click();
            await append.received;
            await quick.click();
            await modal.received;
            if (destination === 'filter') {
                await page.locator('#q').fill('Arc');
                await page.getByRole('button', { name:'Apply filters' }).click();
                await expect(page).toHaveURL(/\/products\?q=Arc/);
                await expect(cards).toHaveCount(4);
            } else {
                await page.locator('nav a[href$="/stocktake"]').click();
                await expect(page).toHaveURL(/\/stocktake$/);
                await expect(page.locator('.stocktake-row')).toHaveCount(12);
            }
            await append.release();
            await modal.release();
            await expect(cards).toHaveCount(destination === 'filter' ? 4 : 0);
            await expect(page.locator('#modal-shell .modal')).toHaveCount(0);
            await page.goBack();
            await expect(page).toHaveURL(/\/products$/);
            await expect(cards).toHaveCount(12);
            await expect(page.locator('#modal-shell .modal')).toHaveCount(0);
        } finally {
            unblocks.forEach(unblock => unblock());
        }
    });
}

test('failed pagination can be retried with the keyboard without duplicating cards', async ({ page }) => {
    const { cards, more, moreUrl } = await openCatalog(page);
    await page.route(moreUrl, route => route.fulfill({status:503, body:'Unavailable'}), {times:1});
    await more.press('Enter');
    await expect(page.getByRole('status').filter({hasText:'Could not load more products'})).toBeVisible();
    await expect(cards).toHaveCount(12);
    await more.press('Enter');
    await expect(cards).toHaveCount(24);
    await expect(cards.nth(12).locator('.product-art')).toBeFocused();
    await expect(page.getByRole('status').filter({hasText:'Could not load more products'})).toHaveCount(0);
});
