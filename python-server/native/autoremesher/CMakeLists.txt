# Builds autoremesher_cli: the quad remesher behind Auto Retopo's "Quad-dominant"
# option (python-server/app/services/autoretopo/quadremesh.py runs it).
#
# Only the Qt-free core of AutoRemesher is compiled (src/AutoRemesher plus its
# bundled isotropicremesher, two meshoptimizer files and Eigen headers). TBB is
# replaced by tbb_shim/, so the only requirements are CMake >= 3.16 and a C++17
# compiler: MSVC 2019+, GCC 9+ or Apple Clang 12+.
#
#   cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
#   cmake --build build --config Release
#
# The executable lands in python-server/bin/<platform>/ (win-x64, linux-x64,
# linux-arm64, mac-arm64, mac-x64), which is where the service looks for it.
# build.sh / build.bat wrap these two commands.
#
# Source: the pinned upstream commit is downloaded and checked against its hash.
# Pass -DAUTOREMESHER_SOURCE_DIR=/path/to/autoremesher to build from a local
# checkout instead (offline builds, or trying a newer upstream revision).
cmake_minimum_required(VERSION 3.16)

if(POLICY CMP0135)
  cmake_policy(SET CMP0135 NEW)  # extracted files get the extraction time
endif()

# Static MSVC runtime: no Visual C++ Redistributable needed on the user's PC.
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
if(APPLE AND NOT CMAKE_OSX_DEPLOYMENT_TARGET)
  set(CMAKE_OSX_DEPLOYMENT_TARGET "11.0" CACHE STRING "Oldest macOS the binary runs on")
endif()

project(autoremesher_cli LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
if(NOT CMAKE_BUILD_TYPE AND NOT CMAKE_CONFIGURATION_TYPES)
  set(CMAKE_BUILD_TYPE Release CACHE STRING "" FORCE)
endif()

set(AUTOREMESHER_REVISION "1068b15b6297fe530ff4f86a403e1b1365be322e")
set(AUTOREMESHER_SHA256 "0a32261da2b5187fa1912e006de5da304f785167a52cb6f6c7d79b76a6a293f2")
set(AUTOREMESHER_SOURCE_DIR "" CACHE PATH "Local AutoRemesher checkout (empty = download the pinned revision)")

if(AUTOREMESHER_SOURCE_DIR)
  set(AR_SRC "${AUTOREMESHER_SOURCE_DIR}")
  set(AR_REVISION_LABEL "local")
else()
  include(FetchContent)
  FetchContent_Declare(autoremesher_upstream
    URL "https://github.com/huxingyi/autoremesher/archive/${AUTOREMESHER_REVISION}.tar.gz"
    URL_HASH "SHA256=${AUTOREMESHER_SHA256}")
  # Upstream has no CMakeLists.txt at its root, so this only downloads and unpacks.
  FetchContent_MakeAvailable(autoremesher_upstream)
  set(AR_SRC "${autoremesher_upstream_SOURCE_DIR}")
  set(AR_REVISION_LABEL "${AUTOREMESHER_REVISION}")
endif()

if(NOT EXISTS "${AR_SRC}/src/AutoRemesher/autoremesher.cpp")
  message(FATAL_ERROR "AutoRemesher sources not found in ${AR_SRC}")
endif()

# --- where the binary goes: python-server/bin/<platform> -------------------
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
set(AR_PLATFORM_TAG "${_os}-${_arch}" CACHE STRING "Folder under python-server/bin")
set(AR_BIN_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../bin/${AR_PLATFORM_TAG}" CACHE PATH "Output folder")

# --- target -----------------------------------------------------------------
file(GLOB AR_CORE_SOURCES CONFIGURE_DEPENDS "${AR_SRC}/src/AutoRemesher/*.cpp")
add_executable(autoremesher_cli
  cli.cpp
  ${AR_CORE_SOURCES}
  "${AR_SRC}/thirdparty/isotropicremesher/isotropicremesher.cpp"
  "${AR_SRC}/thirdparty/isotropicremesher/isotropichalfedgemesh.cpp"
  "${AR_SRC}/thirdparty/isotropicremesher/axisalignedboundingboxtree.cpp"
  "${AR_SRC}/thirdparty/meshoptimizer/src/simplifier.cpp"
  "${AR_SRC}/thirdparty/meshoptimizer/src/indexgenerator.cpp")

# tbb_shim first: it must win over any system TBB/oneTBB headers.
target_include_directories(autoremesher_cli BEFORE PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/tbb_shim")
target_include_directories(autoremesher_cli PRIVATE
  "${AR_SRC}/include"
  "${AR_SRC}/thirdparty/eigen"
  "${AR_SRC}/thirdparty/isotropicremesher"
  "${AR_SRC}/thirdparty/meshoptimizer/src")
target_compile_definitions(autoremesher_cli PRIVATE
  NDEBUG _USE_MATH_DEFINES NOMINMAX
  AR_UPSTREAM_REVISION="${AR_REVISION_LABEL}")

find_package(Threads REQUIRED)
target_link_libraries(autoremesher_cli PRIVATE Threads::Threads)

if(MSVC)
  # The flags upstream's Windows build uses; Eigen needs /bigobj.
  target_compile_options(autoremesher_cli PRIVATE /O2 /bigobj /fp:fast /MP /W0)
else()
  target_compile_options(autoremesher_cli PRIVATE -O3 -w)
  if(NOT APPLE)
    # One file that runs on any glibc-based distro new enough for the glibc it
    # was built against: no libstdc++/libgcc version to match on the target.
    target_link_options(autoremesher_cli PRIVATE -static-libstdc++ -static-libgcc)
  endif()
endif()

set_target_properties(autoremesher_cli PROPERTIES
  RUNTIME_OUTPUT_DIRECTORY "${AR_BIN_DIR}"
  RUNTIME_OUTPUT_DIRECTORY_RELEASE "${AR_BIN_DIR}"
  RUNTIME_OUTPUT_DIRECTORY_RELWITHDEBINFO "${AR_BIN_DIR}"
  RUNTIME_OUTPUT_DIRECTORY_MINSIZEREL "${AR_BIN_DIR}")

message(STATUS "autoremesher_cli -> ${AR_BIN_DIR} (sources: ${AR_SRC})")
