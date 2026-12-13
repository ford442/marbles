cmake_minimum_required(VERSION 3.20)
project(MarblePhysicsWASM CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

if(NOT CMAKE_BUILD_TYPE)
    set(CMAKE_BUILD_TYPE Release)
endif()

add_executable(marble_physics marble_physics.cpp)

# Emscripten glue code must end in .js
set_target_properties(marble_physics PROPERTIES SUFFIX ".js")

if(EMSCRIPTEN)
    # ==================== COMPILE OPTIONS ====================
    # Flags shared by every config.
    target_compile_options(marble_physics PRIVATE
        -msimd128              # WebAssembly SIMD — big win for vec3 math
        -mnontrapping-fptoint  # Cheap float→int (every SIMD-capable browser has it)
        -fvisibility=hidden    # Smaller binary / better inlining
    )

    # Release: max optimization, strict IEEE 754 float semantics.
    #
    # Deliberately NOT -ffast-math. That flag lets the compiler assume no NaN
    # or infinity ever occurs (so guards like `len < 1e-6f` are compiled away
    # for them), reassociate sums and replace x / y with x * (1 / y), all of
    # which make results differ from the JS fallbacks in src/wasm-bridge.js
    # and, in principle, between compiler versions. Ranked races and ghost
    # replays need every client to compute the same bits.
    #
    # What is kept from it is the part that costs nothing in correctness:
    #   -fno-math-errno     sqrt/pow need not set errno → f32.sqrt is one instruction
    #   -fno-trapping-math  float ops cannot trap in WASM, so they may be
    #                       hoisted and speculated freely
    # -ffp-contract=off pins "no fused multiply-add": WASM has none today,
    # but relaxed-simd does, and a contracted a*b+c rounds differently.
    #
    # tests/test_wasm_parity_ulp.js holds the result to a per-kernel ULP bound
    # against the fallbacks, including NaN / ±Infinity inputs.
    target_compile_options(marble_physics PRIVATE
        $<$<CONFIG:Release>:-O3 -fno-math-errno -fno-trapping-math -ffp-contract=off -fno-exceptions>
    )

    # Warnings: a curated set, errors in every config. -Weverything used to
    # bury real warnings under -Wmissing-prototypes / -Wdocumentation noise.
    target_compile_options(marble_physics PRIVATE
        -Wall -Wextra -Wpedantic -Wshadow -Wdouble-promotion
        -Wimplicit-fallthrough -Wnull-dereference -Wundef
        -Werror
    )

    # Debug: -fsanitize=address catches OOB/UAF bugs in the batch kernels'
    # raw pointer arithmetic. CI only compiles it; run it under Node with
    # `./build.sh --debug`.
    target_compile_options(marble_physics PRIVATE
        $<$<CONFIG:Debug>:-O0 -g -fsanitize=address>
    )

    # ==================== LINK / EMSCRIPTEN OPTIONS ====================
    target_link_options(marble_physics PRIVATE
        # Target features must also be on the link line, or codegen done at
        # link time (e.g. if -flto is ever enabled) silently drops SIMD.
        -msimd128
        -mnontrapping-fptoint

        # Reject legacy/unknown settings and implicit runtime exports.
        -sSTRICT=1

        # Embind (C++ ↔ JS)
        --bind
        -lembind

        # Factory pattern (required by src/wasm-bridge.js)
        -sMODULARIZE=1
        -sEXPORT_NAME="MarblePhysicsModule"
        -sEXPORT_ES6=1
        -sINCOMING_MODULE_JS_API=['locateFile','wasmBinary']

        # Target environment. Debug additionally allows "node" so the ASan
        # build can be exercised directly from tests/test_wasm_bridge_wasm.js
        # under Node for local testing (Release stays web,worker-only to match
        # the actual browser deployment target and keep the binary lean).
        -sENVIRONMENT=web,worker$<$<CONFIG:Debug>:,node>

        # Memory — the module is instantiated on the main thread and again in
        # the physics worker, so start small. The only heap users are the
        # 12-byte scalar scratch and the force-field batch buffers (28 B per
        # entity, used from WASM_HEAP_BATCH_MIN = 200 entities up), so 2 MB
        # covers ~70k entities before growth. The 64 MB cap stops a runaway
        # batch from growing the heap unbounded. Debug keeps 32 MB: ASan's
        # shadow memory alone needs ~14 MB at link time.
        -sALLOW_MEMORY_GROWTH=1
        $<$<CONFIG:Release>:-sINITIAL_MEMORY=2097152>
        $<$<CONFIG:Debug>:-sINITIAL_MEMORY=33554432>
        -sMAXIMUM_MEMORY=67108864
        # emmalloc: ~4.7 KB smaller .wasm than dlmalloc. The bridge only
        # mallocs when a batch outgrows its buffers, so allocator speed is moot.
        -sMALLOC=emmalloc

        # Numeric-only module: no file I/O, no setjmp/longjmp.
        -sFILESYSTEM=0
        -sSUPPORT_LONGJMP=0

        -sWASM_BIGINT=1
        -sALLOW_TABLE_GROWTH=1
        -sEXPORTED_FUNCTIONS=['_malloc','_free']
        # HEAPF32 is not listed in EXPORTED_RUNTIME_METHODS: 3.1.50 rejects it
        # there ("invalid item") and already assigns Module.HEAPF32 itself;
        # scripts/check-wasm-artifacts.mjs asserts the glue still does.

        # Release performance & size wins
        $<$<CONFIG:Release>:-O3 -sDISABLE_EXCEPTION_CATCHING=1 -sASSERTIONS=0 --closure 1>

        # Debug: keep the sanitizer's instrumentation and runtime checks intact.
        $<$<CONFIG:Debug>:-fsanitize=address -sASSERTIONS=2>

        # Evaluated and not enabled (see docs/PERFORMANCE_BASELINE.md):
        # -flto — single TU, so no cross-TU inlining to gain; glue grew 15 B.
        # Optional extra aggressive flags (uncomment & test):
        # -sAGGRESSIVE_VARIABLE_ELIMINATION=1
    )
else()
    # Native / testing build: same float semantics as the WASM Release build.
    target_compile_options(marble_physics PRIVATE -O3 -fno-math-errno -fno-trapping-math -ffp-contract=off)
endif()

# ==================== mesh_tools (author-time only) ====================
# meshoptimizer + V-HACD behind Embind, for the map editor and level:lab only.
# It is never imported by the game runtime, so it costs the runtime bundle
# nothing. Vendored sources and pins: third_party/PINS.md.
set(MESHOPT_DIR ${CMAKE_CURRENT_SOURCE_DIR}/third_party/meshoptimizer/src)
set(VHACD_DIR ${CMAKE_CURRENT_SOURCE_DIR}/third_party/vhacd/include)

add_library(mesh_tools_vendor STATIC
    ${MESHOPT_DIR}/allocator.cpp
    ${MESHOPT_DIR}/indexgenerator.cpp
    ${MESHOPT_DIR}/simplifier.cpp
    ${MESHOPT_DIR}/vcacheoptimizer.cpp
    ${MESHOPT_DIR}/overdrawoptimizer.cpp
    ${MESHOPT_DIR}/vfetchoptimizer.cpp
    vhacd_impl.cpp
)
target_include_directories(mesh_tools_vendor SYSTEM PUBLIC ${MESHOPT_DIR} ${VHACD_DIR})
# Single-threaded V-HACD in every TU that sees the header (it shapes the declarations too).
target_compile_definitions(mesh_tools_vendor PUBLIC VHACD_DISABLE_THREADING=1)
# Same float rules as marble_physics; upstream code is built warning-free (-w), not -Werror.
target_compile_options(mesh_tools_vendor PRIVATE -w -O3 -fno-math-errno -fno-trapping-math -ffp-contract=off)

add_executable(mesh_tools mesh_tools.cpp)
set_target_properties(mesh_tools PROPERTIES SUFFIX ".js")
target_link_libraries(mesh_tools PRIVATE mesh_tools_vendor)

if(EMSCRIPTEN)
    # Debug: ASan covers the vendored code too (V-HACD's voxeliser and hull
    # merging are where an out-of-bounds bug would hide).
    target_compile_options(mesh_tools_vendor PRIVATE -msimd128 -fno-exceptions $<$<CONFIG:Debug>:-g -fsanitize=address>)
    target_compile_options(mesh_tools PRIVATE
        -msimd128
        -fvisibility=hidden
        $<$<CONFIG:Release>:-O3 -fno-math-errno -fno-trapping-math -ffp-contract=off -fno-exceptions>
        $<$<CONFIG:Debug>:-O0 -g -fsanitize=address>
        -Wall -Wextra -Wpedantic -Wshadow -Wdouble-promotion
        -Wimplicit-fallthrough -Wnull-dereference -Wundef
        -Werror
    )
    target_link_options(mesh_tools PRIVATE
        -msimd128
        -sSTRICT=1
        --bind
        -lembind
        -sMODULARIZE=1
        --no-entry
        -sEXPORT_NAME="MeshToolsModule"
        -sEXPORT_ES6=1
        -sINCOMING_MODULE_JS_API=['locateFile','wasmBinary']
        # web,worker for the editor; node for level:lab and the parity tests.
        -sENVIRONMENT=web,worker,node
        # V-HACD voxelises the mesh: memory scales with `resolution`. 16 MB
        # start (64 MB under ASan, whose shadow memory needs room), 1 GB
        # ceiling (resolution is clamped in mesh_tools.cpp).
        -sALLOW_MEMORY_GROWTH=1
        $<$<CONFIG:Release>:-sINITIAL_MEMORY=16777216>
        $<$<CONFIG:Debug>:-sINITIAL_MEMORY=67108864>
        -sMAXIMUM_MEMORY=1073741824
        -sFILESYSTEM=0
        -sSUPPORT_LONGJMP=0
        -sWASM_BIGINT=1
        $<$<CONFIG:Release>:-O3 -sDISABLE_EXCEPTION_CATCHING=1 -sASSERTIONS=0 --closure 1>
        $<$<CONFIG:Debug>:-fsanitize=address -sASSERTIONS=2>
    )
else()
    target_compile_options(mesh_tools PRIVATE -O3 -fno-math-errno -fno-trapping-math -ffp-contract=off)
endif()
