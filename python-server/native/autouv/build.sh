#!/usr/bin/env bash
# Build the autouv_native library into python-server/bin/<platform>/ (Linux and macOS).
# Needs CMake >= 3.18 and a C++17 compiler:
#   Linux: sudo apt install cmake g++      (Fedora: sudo dnf install cmake gcc-c++)
#   macOS: xcode-select --install && brew install cmake
# Extra arguments go to the CMake configure step, e.g.
#   ./build.sh -DEIGEN_SOURCE_DIR=$HOME/src/eigen-3.4.0
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
build_dir="${AUTOUV_BUILD_DIR:-$here/build}"
jobs="$( (command -v nproc >/dev/null && nproc) || sysctl -n hw.logicalcpu 2>/dev/null || echo 4)"

cmake -S "$here" -B "$build_dir" -DCMAKE_BUILD_TYPE=Release "$@"
cmake --build "$build_dir" --config Release --parallel "$jobs"
