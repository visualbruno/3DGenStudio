// Forwarding header: see tbb/shim_detail.h. Present so __has_include(<oneapi/tbb/...>)
// in the AutoRemesher sources resolves to the shim, never to a system oneTBB.
#pragma once
#include "../../tbb/shim_detail.h"
