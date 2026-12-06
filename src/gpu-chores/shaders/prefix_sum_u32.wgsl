// gpu-chores: hierarchical prefix sum over u32 values.
//
// One level of the scan. The host drives it recursively:
//
//   level(values, n):
//     `block_scan`  per-64-element scan of `values` into `out`, one block
//                   total per workgroup into `blockSums`.
//     if blocks > 1:
//       level(blockSums, blocks)   // scan the block totals in place
//       `add_offsets`              // out[i] += scanned blockSums[block]
//
// so any count up to 64 * 65535 elements per level scans in
// O(log64 n) levels, with no single-threaded pass (unlike `compact_f32`'s
// `scan_blocks`, which is fine for the 8k particle pool but not at scale).
//
// u32 arithmetic wraps on overflow, matching the CPU golden
// (`prefixSumU32Cpu`, which also stores into a Uint32Array).

struct ScanParams {
    count: u32,     // elements in `values`
    inclusive: u32, // 0 = exclusive, 1 = inclusive
    _pad0: u32,
    _pad1: u32,
};

@group(0) @binding(0) var<storage, read> values: array<u32>;
@group(0) @binding(1) var<storage, read_write> out: array<u32>;
@group(0) @binding(2) var<storage, read_write> blockSums: array<u32>;
@group(0) @binding(3) var<uniform> params: ScanParams;

var<workgroup> scratch: array<u32, 64>;

@compute @workgroup_size(64)
fn block_scan(
    @builtin(global_invocation_id) gid: vec3<u32>,
    @builtin(local_invocation_id) lid: vec3<u32>,
    @builtin(workgroup_id) wid: vec3<u32>,
) {
    var v = 0u;
    if (gid.x < params.count) { v = values[gid.x]; }
    scratch[lid.x] = v;
    workgroupBarrier();

    // Hillis-Steele inclusive scan over the 64-wide block.
    var offset = 1u;
    loop {
        if (offset >= 64u) { break; }
        var addend = 0u;
        if (lid.x >= offset) {
            addend = scratch[lid.x - offset];
        }
        workgroupBarrier();
        scratch[lid.x] = scratch[lid.x] + addend;
        workgroupBarrier();
        offset = offset << 1u;
    }

    if (gid.x < params.count) {
        if (params.inclusive == 1u) {
            out[gid.x] = scratch[lid.x];
        } else {
            out[gid.x] = scratch[lid.x] - v;
        }
    }
    if (lid.x == 63u) {
        blockSums[wid.x] = scratch[63u];
    }
}

// `blockSums` here is the *scanned* (exclusive) block totals of this level.
@compute @workgroup_size(64)
fn add_offsets(
    @builtin(global_invocation_id) gid: vec3<u32>,
    @builtin(workgroup_id) wid: vec3<u32>,
) {
    if (gid.x >= params.count) { return; }
    out[gid.x] = out[gid.x] + blockSums[wid.x];
}
