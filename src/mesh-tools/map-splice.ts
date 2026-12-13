/**
 * Set one field of one zone in a hand-formatted map file, leaving every other
 * byte of the file as it was (`level:lab --bake --write`). A small scanner
 * that understands JSON strings finds the zone object and the key.
 */

interface Span { start: number; end: number } // [start, end) of a JSON value

/** Index just past the JSON string starting at `i` (text[i] === '"'). */
function skipString(text: string, i: number): number {
    for (let j = i + 1; j < text.length; j++) {
        if (text[j] === '\\') j++;
        else if (text[j] === '"') return j + 1;
    }
    throw new Error('unterminated string');
}

function skipWs(text: string, i: number): number {
    while (i < text.length && /\s/.test(text[i] as string)) i++;
    return i;
}

/** Span of the JSON value starting at `i`. */
function valueSpan(text: string, i: number): Span {
    i = skipWs(text, i);
    const c = text[i];
    if (c === '"') return { start: i, end: skipString(text, i) };
    if (c === '{' || c === '[') {
        let depth = 0;
        for (let j = i; j < text.length; j++) {
            const ch = text[j];
            if (ch === '"') { j = skipString(text, j) - 1; continue; }
            if (ch === '{' || ch === '[') depth++;
            else if (ch === '}' || ch === ']') {
                depth--;
                if (depth === 0) return { start: i, end: j + 1 };
            }
        }
        throw new Error('unbalanced brackets');
    }
    let j = i;
    while (j < text.length && !/[\s,}\]]/.test(text[j] as string)) j++;
    return { start: i, end: j };
}

/** Members of the object whose `{` is at `start`: key name → { keyStart, value }. */
function objectMembers(text: string, start: number): Map<string, { keyStart: number; value: Span }> {
    const members = new Map<string, { keyStart: number; value: Span }>();
    let i = skipWs(text, start + 1);
    while (text[i] !== '}') {
        if (text[i] !== '"') throw new Error(`expected a key at ${i}`);
        const keyEnd = skipString(text, i);
        const key = JSON.parse(text.slice(i, keyEnd)) as string;
        const colon = skipWs(text, keyEnd);
        if (text[colon] !== ':') throw new Error(`expected ':' at ${colon}`);
        const value = valueSpan(text, colon + 1);
        members.set(key, { keyStart: i, value });
        i = skipWs(text, value.end);
        if (text[i] === ',') i = skipWs(text, i + 1);
    }
    return members;
}

/** Elements of the array whose `[` is at `start`. */
function arrayElements(text: string, start: number): Span[] {
    const out: Span[] = [];
    let i = skipWs(text, start + 1);
    while (text[i] !== ']') {
        const v = valueSpan(text, i);
        out.push(v);
        i = skipWs(text, v.end);
        if (text[i] === ',') i = skipWs(text, i + 1);
    }
    return out;
}

/**
 * JSON with objects broken over lines and arrays of numbers / strings kept
 * on one line (vertex arrays stay readable in a diff).
 */
export function formatCompactJson(value: unknown, indent: string, step = '  '): string {
    if (Array.isArray(value)) {
        if (value.every((v) => v === null || typeof v !== 'object')) return JSON.stringify(value).replace(/,/g, ', ');
        const inner = indent + step;
        return `[\n${value.map((v) => inner + formatCompactJson(v, inner, step)).join(',\n')}\n${indent}]`;
    }
    if (value && typeof value === 'object') {
        const entries = Object.entries(value).filter(([, v]) => v !== undefined);
        if (!entries.length) return '{}';
        const inner = indent + step;
        return `{\n${entries.map(([k, v]) => `${inner}${JSON.stringify(k)}: ${formatCompactJson(v, inner, step)}`).join(',\n')}\n${indent}}`;
    }
    return JSON.stringify(value);
}

/**
 * Return `text` with `zones[zoneIndex][key]` set to `value` (or removed when
 * `value` is undefined). Formatting elsewhere is untouched.
 */
export function spliceZoneField(text: string, zoneIndex: number, key: string, value: unknown): string {
    const root = skipWs(text, 0);
    if (text[root] !== '{') throw new Error('map is not a JSON object');
    const zones = objectMembers(text, root).get('zones');
    if (!zones || text[zones.value.start] !== '[') throw new Error('map has no zones array');
    const zone = arrayElements(text, zones.value.start)[zoneIndex];
    if (!zone || text[zone.start] !== '{') throw new Error(`zone ${zoneIndex} is not an object`);

    const members = objectMembers(text, zone.start);
    const existing = members.get(key);
    // Indentation of the zone's members (from its first member's line), else two deeper than the zone.
    const firstKey = [...members.values()][0]?.keyStart;
    const lineStart = (pos: number) => text.lastIndexOf('\n', pos - 1) + 1;
    const zoneIndent = text.slice(lineStart(zone.start), zone.start).match(/^\s*/)?.[0] ?? '';
    const memberIndent = firstKey !== undefined && lineStart(firstKey) > zone.start
        ? text.slice(lineStart(firstKey), firstKey)
        : `${zoneIndent}  `;

    if (value === undefined) {
        if (!existing) return text;
        // Remove `, "key": value` (or `"key": value,` when it is first).
        const before = text.lastIndexOf(',', existing.keyStart);
        if (before > zone.start) return text.slice(0, before) + text.slice(existing.value.end);
        const after = skipWs(text, existing.value.end);
        return text.slice(0, existing.keyStart) + text.slice(text[after] === ',' ? skipWs(text, after + 1) : after);
    }

    const formatted = formatCompactJson(value, memberIndent);
    if (existing) return text.slice(0, existing.value.start) + formatted + text.slice(existing.value.end);

    // Insert as the last member, after the last value.
    let last = zone.end - 1; // the closing brace
    while (last > zone.start && /\s/.test(text[last - 1] as string)) last--;
    const sep = members.size ? ',' : '';
    const close = text.slice(last, zone.end - 1);
    return `${text.slice(0, last)}${sep}\n${memberIndent}${JSON.stringify(key)}: ${formatted}${close.includes('\n') ? close : `\n${zoneIndent}`}}${text.slice(zone.end)}`;
}
