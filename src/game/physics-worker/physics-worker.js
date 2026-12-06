// @ts-check
import { initMarblePhysicsWasm } from '../../wasm-bridge.js';
import { WORKER_MSG } from './protocol.js';

// Install the message handler before the Rapier module's asynchronous WASM
// initialization, otherwise the initial buffer message can arrive too early.
const simReady = import('./worker-sim.js').then(({ createWorkerSim }) =>
    createWorkerSim({ post: (msg) => self.postMessage(msg) }),
);

initMarblePhysicsWasm().catch(() => {});

/** @param {MessageEvent<import('./protocol.js').WorkerInboundMessage>} event posted by `WorkerPhysicsBackend` */
self.onmessage = (event) => {
    simReady.then(
        (sim) => sim.handleMessage(event.data),
        (error) => self.postMessage({
            type: WORKER_MSG.INIT_ERROR,
            message: error instanceof Error ? error.message : String(error),
        }),
    );
};
