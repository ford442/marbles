// The V-HACD 4 implementation lives in its header. Compile it once, here, as
// its own translation unit, single-threaded (see third_party/PINS.md). Built
// without the curated -Werror warning set (CMakeLists.txt): vendored code.
#define ENABLE_VHACD_IMPLEMENTATION 1
#define VHACD_DISABLE_THREADING 1
#include "VHACD.h"
