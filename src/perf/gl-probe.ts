/**
 * GL probe for `?bench=`: counts draw calls per frame and times the GPU with
 * `EXT_disjoint_timer_query_webgl2` where the browser has it.
 *
 * Filament's web build exposes no draw-call counter, so the probe wraps the
 * WebGL2 draw entry points on the prototype. It must be installed before the
 * engine creates its context (`main.js` does that for `?bench=`), and it adds
 * a counter increment per draw: bench numbers include that overhead, which is
 * the same for every run and every baseline.
 */

const DRAW_METHODS = ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements'] as const;

interface TimerExt { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number }

export interface GlProbe {
    /** Draw calls since the last `takeDrawCalls()`. */
    takeDrawCalls(): number;
    /** True once a context with the timer-query extension was seen. */
    readonly gpuTimerSupported: boolean;
    beginGpu(): void;
    endGpu(): void;
    /** Elapsed GPU ms of the most recent finished query (null until one resolves). */
    pollGpuMs(): number | null;
}

let installed: GlProbe | null = null;

export function installGlProbe(): GlProbe {
    if (installed) return installed;
    let draws = 0;
    let gl: WebGL2RenderingContext | null = null;
    let ext: TimerExt | null = null;
    let open: WebGLQuery | null = null;
    const pending: WebGLQuery[] = [];
    let lastGpuMs: number | null = null;

    if (typeof WebGL2RenderingContext !== 'undefined') {
        const proto = WebGL2RenderingContext.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
        for (const name of DRAW_METHODS) {
            const original = proto[name];
            if (typeof original !== 'function') continue;
            proto[name] = function (this: WebGL2RenderingContext, ...args: unknown[]) {
                draws++;
                return original.apply(this, args);
            };
        }
        const getContext = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: unknown[]) {
            const ctx = (getContext as (...a: unknown[]) => unknown).apply(this, args);
            if (!gl && ctx instanceof WebGL2RenderingContext) {
                gl = ctx;
                ext = ctx.getExtension('EXT_disjoint_timer_query_webgl2') as TimerExt | null;
            }
            return ctx;
        } as typeof HTMLCanvasElement.prototype.getContext;
    }

    installed = {
        takeDrawCalls() {
            const n = draws;
            draws = 0;
            return n;
        },
        get gpuTimerSupported() { return ext !== null; },
        beginGpu() {
            if (!gl || !ext || open) return;
            const q = gl.createQuery();
            if (!q) return;
            gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
            open = q;
        },
        endGpu() {
            if (!gl || !ext || !open) return;
            gl.endQuery(ext.TIME_ELAPSED_EXT);
            pending.push(open);
            open = null;
        },
        pollGpuMs() {
            if (!gl || !ext) return null;
            // A disjoint event (clock change, GPU reset) invalidates every query in flight.
            const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT) as boolean;
            while (pending.length) {
                const q = pending[0]!;
                if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
                pending.shift();
                if (!disjoint) lastGpuMs = (gl.getQueryParameter(q, gl.QUERY_RESULT) as number) / 1e6;
                gl.deleteQuery(q);
            }
            if (pending.length > 8) for (const q of pending.splice(0, pending.length - 8)) gl.deleteQuery(q);
            return lastGpuMs;
        },
    };
    return installed;
}
