import Gyos from 'gyosjs/csp/auto';
import 'gyosjs/styles.css';

Gyos.scope('ProductForm', () => ({
    step: 1,
    maxStep: 3,
    name: '',
    sku: '',
    category: '',
    description: '',
    price: 0,
    status: 'draft',
    stock: 0,
    next() {
        this.step = Math.min(this.maxStep, this.step + 1);
        window.scrollTo({ top: 0, behavior: 'smooth' });
    },
    previous() {
        this.step = Math.max(1, this.step - 1);
        window.scrollTo({ top: 0, behavior: 'smooth' });
    },
    goTo(step) {
        this.step = Math.max(1, Math.min(this.maxStep, step));
    },
    formatPrice() {
        return Number(this.price || 0).toFixed(2);
    },
}));

Gyos.scope('ConfirmAction', () => ({
    message: 'Continue?',
    confirm(event) {
        if (!window.confirm(this.message)) event.preventDefault();
    },
}));

Gyos.scope('CatalogGrid', () => {
    let pending;
    let stopWatchingNavigation;

    return {
        loading: false,
        loadError: '',
        onMount() {
            stopWatchingNavigation = Gyos.onBeforeNavigate((_, navigation) => {
                // Quick view only replaces the modal and can run alongside pagination.
                if (navigation.trigger?.getAttribute('g-target') !== '#modal-shell') pending?.abort();
            });
        },
        onUnmount() {
            stopWatchingNavigation?.();
            pending?.abort();
            pending = undefined;
        },
        async loadMore(event) {
            if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

            event.preventDefault();
            if (this.loading) return;

            const link = event.currentTarget;
            const controller = new AbortController();
            pending = controller;
            this.loading = true;
            this.loadError = '';
            try {
                const response = await fetch(link.getAttribute('g-router-link'), {
                    headers: { Accept: 'text/html' },
                    signal: controller.signal,
                });
                if (!response.ok || response.redirected || !response.headers.get('content-type')?.startsWith('text/html')) {
                    throw new Error('Unexpected catalog page response');
                }
                const source = new DOMParser().parseFromString(await response.text(), 'text/html').querySelector('#product-grid');
                if (!source?.querySelector('.product-card')) throw new Error('Missing catalog products');
                if (controller.signal.aborted || !link.isConnected) return;

                const newItems = Array.from(source.children, child => document.importNode(child, true));
                const restoreFocus = document.activeElement === link;
                Gyos.cleanup(link);
                link.replaceWith(...newItems);
                newItems.forEach(item => Gyos.mountTree(item));
                if (restoreFocus) newItems[0].querySelector('a')?.focus({ preventScroll: true });
            } catch {
                if (!controller.signal.aborted) this.loadError = 'Could not load more products. Try again.';
            } finally {
                if (pending === controller) {
                    pending = undefined;
                    this.loading = false;
                }
            }
        },
    };
});

Gyos.scope('Stocktake', () => ({
    expected: {},
    counts: {},
    get changedCount() {
        return Object.keys(this.expected).filter(id => this.isChanged(id)).length;
    },
    get totalVariance() {
        return Object.keys(this.expected).reduce((total, id) => total + this.variance(id), 0);
    },
    variance(id) {
        return Number(this.counts[id] ?? 0) - Number(this.expected[id] ?? 0);
    },
    isChanged(id) {
        return this.variance(id) !== 0;
    },
    hasError(id) {
        return Boolean(this.stocktakeForm?.errors?.()[`counts[${id}]`]);
    },
}));

Gyos.scope('Scratchpad', {
    open: false,
    note: '',
    startedAt: Date.now(),
    elapsed: '00:00',
    timer: null,
    onMount() {
        const tick = () => {
            const seconds = Math.floor((Date.now() - this.startedAt) / 1000);
            this.elapsed = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
        };
        tick();
        this.timer = window.setInterval(tick, 1000);
    },
    onUnmount() {
        if (this.timer) window.clearInterval(this.timer);
    },
});

window.Gyos = Gyos;
