#!/usr/bin/env bash
# Build autoremesher_cli into python-server/bin/<platform>/ (Linux and macOS).
# Needs CMake >= 3.16 and a C++17 compiler:
#   Linux: sudo apt install cmake g++      (Fedora: sudo dnf install cmake gcc-c++)
#   macOS: xcode-select --install && brew install cmake
# Extra arguments go to the CMake configure step, e.g.
#   ./build.sh -DAUTOREMESHER_SOURCE_DIR=$HOME/src/autoremesher
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
build_dir="${AR_BUILD_DIR:-$here/build}"
jobs="$( (command -v nproc >/dev/null && nproc) || sysctl -n hw.logicalcpu 2>/dev/null || echo 4)"

cmake -S "$here" -B "$build_dir" -DCMAKE_BUILD_TYPE=Release "$@"
cmake --build "$build_dir" --config Release --parallel "$jobs"
