// Inlined into <head> by vite-plugin-marbles-pwa (before any other script).
// Counts real bytes of the boot files (window.__BOOT__.files, decoded sizes
// from the build) as they stream in, by tee-ing the body of every matching
// fetch(), plus a PerformanceObserver for resources that are not fetched
// (scripts, modulepreloads). Reports to window.updateLoadingBytes.
(() => {
    const boot = window.__BOOT__;
    if (!boot || !boot.total) return;
    const sizes = {};
    for (const rel of Object.keys(boot.files)) sizes[new URL(rel, document.baseURI).href] = boot.files[rel];
    const loaded = {};
    const state = (window.__bootBytes = { loaded: 0, total: boot.total });
    const report = () => {
        let sum = 0;
        for (const k in loaded) sum += loaded[k];
        state.loaded = Math.min(sum, state.total);
        if (typeof window.updateLoadingBytes === 'function') window.updateLoadingBytes(state.loaded, state.total);
    };
    const nativeFetch = window.fetch;
    if (typeof nativeFetch === 'function') {
        window.fetch = function (input, ...rest) {
            const promise = nativeFetch.call(this, input, ...rest);
            let abs;
            try {
                abs = new URL(typeof input === 'string' ? input : input && input.url, document.baseURI).href.split('#')[0];
            } catch {
                return promise;
            }
            const size = sizes[abs];
            if (size == null) return promise;
            return promise.then((res) => {
                if (!res.ok || !res.body) return res;
                try {
                    const reader = res.clone().body.getReader();
                    let seen = 0;
                    const pump = () => {
                        reader.read().then((r) => {
                            if (r.done) { loaded[abs] = size; report(); return; }
                            seen += r.value.length;
                            loaded[abs] = Math.min(seen, size);
                            report();
                            pump();
                        }, () => {});
                    };
                    pump();
                } catch {
                    // The consumer still gets the response.
                }
                return res;
            });
        };
    }
    try {
        new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
                const size = sizes[entry.name.split('#')[0]];
                if (size != null && (loaded[entry.name] || 0) < size) { loaded[entry.name] = size; report(); }
            }
        }).observe({ type: 'resource', buffered: true });
    } catch {
        // Unsupported: the fetch tee still reports.
    }
})();
