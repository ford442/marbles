/**
 * Map version identity for ranked runs and leaderboards: SHA-256 of the map
 * definition's canonical JSON (object keys sorted, no whitespace, numbers as
 * JS prints them). The client hashes the map it played and the verifier
 * hashes the server's copy with this same function; the API rejects a run
 * whose hash differs (the map changed since the run was recorded).
 */

export function canonicalJson(value: unknown): string {
    if (value === null || typeof value !== 'object') {
        // JSON.stringify(undefined) is undefined; nested undefineds are dropped below.
        return JSON.stringify(value) ?? 'null';
    }
    if (Array.isArray(value)) {
        return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
    }
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export async function sha256Hex(text: string): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Hash of an authored map definition (the JSON file / workshop mapJson, parsed). */
export function mapHash(mapDef: unknown): Promise<string> {
    return sha256Hex(canonicalJson(mapDef));
}
