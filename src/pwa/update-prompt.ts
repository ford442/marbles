// "Update available" toast: shown when a new build finished installing.
import { applyUpdate, onUpdateReady } from './register-sw.ts';

export function initUpdatePrompt(): void {
    onUpdateReady(() => {
        if (document.getElementById('pwa-update-toast')) return;
        const toast = document.createElement('div');
        toast.id = 'pwa-update-toast';
        toast.setAttribute('role', 'status');
        toast.style.cssText = 'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483000;'
            + 'display:flex;gap:12px;align-items:center;padding:10px 16px;border-radius:10px;background:#16213e;'
            + 'color:#fff;border:1px solid #e94560;font:14px sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.5);';
        const text = document.createElement('span');
        text.textContent = 'A new version of Marbles 3D is ready.';
        const update = document.createElement('button');
        update.textContent = 'Update';
        update.style.cssText = 'background:#e94560;color:#fff;border:0;border-radius:6px;padding:6px 12px;cursor:pointer;';
        update.addEventListener('click', () => applyUpdate());
        const later = document.createElement('button');
        later.textContent = 'Later';
        later.style.cssText = 'background:transparent;color:#aaa;border:0;cursor:pointer;';
        later.addEventListener('click', () => toast.remove());
        toast.append(text, update, later);
        document.body.appendChild(toast);
    });
}
