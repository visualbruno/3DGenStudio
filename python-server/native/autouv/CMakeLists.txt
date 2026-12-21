# Builds autouv_native: the C++ kernels behind Auto UV
# (python-server/app/services/autouv/_native.py loads it with ctypes; without
# it Auto UV runs its Python implementation, just slower).
#
# A shared library, not an executable: Auto UV calls these kernels thousands
# of times per mesh, far too often to start a process each time.
#
# Requirements: CMake >= 3.18 and a C++17 compiler (MSVC 2019+, GCC 9+, Apple
# Clang 12+). Eigen (header-only) is downloaded at a pinned version and checked
# against its hash; -DEIGEN_SOURCE_DIR=/path/to/eigen builds offline instead.
#
#   cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
#   cmake --build build --config Release
#
# The library lands in python-server/bin/<platform>/ (win-x64, linux-x64,
# linux-arm64, mac-arm64, mac-x64) next to autoremesher_cli, which is where
# _native.py looks. build.sh / build.bat wrap the two commands.
cmake_minimum_required(VERSION 3.18)

if(POLICY CMP0135)
  cmake_policy(SET CMP0135 NEW)
endif()

# Static MSVC runtime: no Visual C++ Redistributable needed on the user's PC.
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
if(APPLE AND NOT CMAKE_OSX_DEPLOYMENT_TARGET)
  set(CMAKE_OSX_DEPLOYMENT_TARGET "11.0" CACHE STRING "Oldest macOS the library runs on")
endif()

project(autouv_native LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_VISIBILITY_PRESET hidden)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
if(NOT CMAKE_BUILD_TYPE AND NOT CMAKE_CONFIGURATION_TYPES)
  set(CMAKE_BUILD_TYPE Release CACHE STRING "" FORCE)
endif()

# --- Eigen (headers only) ----------------------------------------------------
set(EIGEN_VERSION "3.4.0")
set(EIGEN_SHA256 "8586084f71f9bde545ee7fa6d00288b264a2b7ac3607b974e54d13e7162c1c72")
set(EIGEN_SOURCE_DIR "" CACHE PATH "Local Eigen checkout (empty = download the pinned release)")
if(EIGEN_SOURCE_DIR)
  set(EIGEN_INCLUDE "${EIGEN_SOURCE_DIR}")
else()
  include(FetchContent)
  # SOURCE_SUBDIR points at a folder Eigen does not have, so MakeAvailable only
  # downloads and unpacks: Eigen's own CMake project (tests, docs) never runs.
  FetchContent_Declare(eigen
    URL "https://gitlab.com/libeigen/eigen/-/archive/${EIGEN_VERSION}/eigen-${EIGEN_VERSION}.tar.gz"
    URL_HASH "SHA256=${EIGEN_SHA256}"
    SOURCE_SUBDIR "headers-only")
  FetchContent_MakeAvailable(eigen)
  set(EIGEN_INCLUDE "${eigen_SOURCE_DIR}")
endif()
if(NOT EXISTS "${EIGEN_INCLUDE}/Eigen/Sparse")
  message(FATAL_ERROR "Eigen headers not found in ${EIGEN_INCLUDE}")
endif()

# --- where the library goes: python-server/bin/<platform> ---------------------
string(TOLOWER "${CMAKE_SYSTEM_PROCESSOR}" _proc)
if(APPLE AND CMAKE_OSX_ARCHITECTURES)
  string(TOLOWER "${CMAKE_OSX_ARCHITECTURES}" _proc)
endif()
if(_proc MATCHES "arm64|aarch64")
  set(_arch "arm64")
elseif(_proc MATCHES "amd64|x86_64|x64")
  set(_arch "x64")
else()
  set(_arch "${_proc}")
endif()
if(WIN32)
  set(_os "win")
elseif(APPLE)
  set(_os "mac")
else()
  set(_os "linux")
endif()
set(AUTOUV_PLATFORM_TAG "${_os}-${_arch}" CACHE STRING "Folder under python-server/bin")
set(AUTOUV_OUT "${CMAKE_CURRENT_SOURCE_DIR}/../../bin/${AUTOUV_PLATFORM_TAG}")

# third_party/meshoptimizer: the simplifier of meshoptimizer v1.3 (MIT, see its
# LICENSE.md), vendored as-is for src/simplify.cpp (Auto Retopo "Hard surface").
add_library(autouv_native SHARED src/flatten.cpp src/chart.cpp src/segment.cpp src/pack.cpp src/unfold.cpp src/remesh.cpp
  src/simplify.cpp third_party/meshoptimizer/simplifier.cpp third_party/meshoptimizer/allocator.cpp)
target_include_directories(autouv_native SYSTEM PRIVATE "${EIGEN_INCLUDE}")
# MPL2-only Eigen (no LGPL parts), and no Eigen-internal threads: the caller
# decides the parallelism.
target_compile_definitions(autouv_native PRIVATE EIGEN_MPL2_ONLY EIGEN_DONT_PARALLELIZE)

if(MSVC)
  # /fp:precise without contraction: no fused multiply-adds, so results do not
  # depend on the CPU and match the GCC/Clang builds.
  target_compile_options(autouv_native PRIVATE /O2 /fp:precise /fp:contract- /permissive- /W3 /bigobj)
else()
  target_compile_options(autouv_native PRIVATE -O2 -ffp-contract=off -Wall)
  if(NOT APPLE)
    # A self-contained .so: no dependency on the user's libstdc++ version.
    target_link_options(autouv_native PRIVATE -static-libstdc++ -static-libgcc)
  endif()
endif()

foreach(_cfg "" _DEBUG _RELEASE _RELWITHDEBINFO _MINSIZEREL)
  set_target_properties(autouv_native PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY${_cfg} "${AUTOUV_OUT}"   # .dll
    LIBRARY_OUTPUT_DIRECTORY${_cfg} "${AUTOUV_OUT}")  # .so / .dylib
endforeach()
