/**
 * Canonical JSON for generated maps: fixed key order (the generator builds
 * objects in order), two-space indent, arrays of scalars on one line. The
 * same map always serialises to the same bytes.
 */
export function formatJson(value: unknown, indent = 0): string {
    const pad = '  '.repeat(indent);
    const inner = '  '.repeat(indent + 1);
    if (Array.isArray(value)) {
        if (value.length === 0) return '[]';
        if (value.every((v) => v === null || typeof v !== 'object')) return `[${value.map((v) => JSON.stringify(v)).join(', ')}]`;
        // Solution segments and other flat objects stay on one line.
        return `[\n${value.map((v) => `${inner}${formatJson(v, indent + 1)}`).join(',\n')}\n${pad}]`;
    }
    if (value !== null && typeof value === 'object') {
        const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
        if (entries.length === 0) return '{}';
        const flat = entries.every(([, v]) => v === null || typeof v !== 'object' || (Array.isArray(v) && v.every((x) => x === null || typeof x !== 'object')));
        if (flat && entries.length <= 6 && indent > 2) {
            return `{ ${entries.map(([k, v]) => `${JSON.stringify(k)}: ${formatJson(v, indent + 1)}`).join(', ')} }`;
        }
        return `{\n${entries.map(([k, v]) => `${inner}${JSON.stringify(k)}: ${formatJson(v, indent + 1)}`).join(',\n')}\n${pad}}`;
    }
    return JSON.stringify(value);
}

export function serializeMap(map: unknown): string {
    return `${formatJson(map)}\n`;
}
