@echo off
:: Start the 3D Gen Studio Python mesh-processing service.
:: On first run: uses `uv` to provision a pinned standalone Python (see
:: .python-version), create a local virtual environment, install the base (CPU)
:: requirements, then auto-detect an NVIDIA GPU and install matching GPU
:: acceleration (Warp + the correct cupy-cudaXXx wheel for your CUDA version).
::
:: uv gives every machine the SAME Python without depending on a system install
:: (mirrors thirdparty/skintokens). It is auto-downloaded if not already present.
setlocal enabledelayedexpansion
cd /d "%~dp0"
set "PYVER=3.13"

call :ensure_uv || goto :error

if not exist ".venv\Scripts\python.exe" (
  call :setup || goto :error
) else (
  call ".venv\Scripts\activate.bat"
)

:: CMake for the native builds below: the one on PATH, else the copy Visual
:: Studio 2019+ installs with its C++ workload (found with vswhere), so a
:: machine with Visual Studio needs nothing else.
call :find_cmake

:: Quad remesher (Auto Retopo's Quad-dominant option): a native binary built
:: from native\autoremesher. Without it Quad-dominant falls back to triangles and
:: says so, so a failed build is not fatal; it is retried on the next start.
:: Needs CMake and Visual Studio 2019/2022 (or Build Tools) with C++.
if not exist "bin\win-x64\autoremesher_cli.exe" (
  where cmake >nul 2>nul
  if !errorlevel! equ 0 (
    echo Building the quad remesher ^(one time, about a minute^)...
    call native\autoremesher\build.bat > native\autoremesher\build.log 2>&1
    if exist "bin\win-x64\autoremesher_cli.exe" (
      echo Quad remesher built.
    ) else (
      echo Quad remesher build failed ^(see native\autoremesher\build.log^); Quad-dominant will keep triangles.
    )
  ) else (
    echo Note: CMake and Visual Studio C++ are needed to build the quad remesher ^(Quad-dominant^).
  )
)

:: Auto UV's C++ kernels: a native library built from native\autouv. Without it
:: Auto UV runs its Python code (same result, several times slower), so a
:: failed build is not fatal; it is retried on the next start.
if not exist "bin\win-x64\autouv_native.dll" (
  where cmake >nul 2>nul
  if !errorlevel! equ 0 (
    echo Building the Auto UV kernels ^(one time, about a minute^)...
    call native\autouv\build.bat > native\autouv\build.log 2>&1
    if exist "bin\win-x64\autouv_native.dll" (
      echo Auto UV kernels built.
    ) else (
      echo Auto UV kernel build failed ^(see native\autouv\build.log^); Auto UV will run slower.
    )
  )
)

:: Override host/port via env if needed, e.g. set MESHTOOLS_PORT=8200
python main.py
goto :eof


:find_cmake
where cmake >nul 2>nul && exit /b 0
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" exit /b 1
set "VSDIR="
for /f "usebackq tokens=*" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSDIR=%%i"
if not defined VSDIR exit /b 1
set "VSCMAKE=%VSDIR%\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin"
if not exist "%VSCMAKE%\cmake.exe" exit /b 1
set "PATH=%VSCMAKE%;%PATH%"
echo Using the CMake bundled with Visual Studio: %VSCMAKE%
exit /b 0


:ensure_uv
set "UV="
where uv >nul 2>nul && set "UV=uv"
if not defined UV if exist "%USERPROFILE%\.local\bin\uv.exe" set "UV=%USERPROFILE%\.local\bin\uv.exe"
if not defined UV (
  echo Installing uv ^(Python toolchain manager^)...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://astral.sh/uv/install.ps1 | iex" || exit /b 1
  set "UV=%USERPROFILE%\.local\bin\uv.exe"
)
exit /b 0


:setup
echo Provisioning Python %PYVER% via uv...
"%UV%" python install %PYVER% || exit /b 1

echo Creating virtual environment ^(Python %PYVER%^)...
"%UV%" venv .venv --python %PYVER% || exit /b 1
call ".venv\Scripts\activate.bat"

echo.
echo Installing base (CPU) requirements...
"%UV%" pip install -r requirements.txt || exit /b 1

:: --- Optional NVIDIA GPU acceleration -------------------------------------
:: detect_cuda.py prints the matching CuPy wheel (e.g. cupy-cuda13x) when an
:: NVIDIA GPU is present, or nothing otherwise. Force a specific wheel with
:: MESHTOOLS_CUPY_PACKAGE, or skip GPU deps entirely with MESHTOOLS_SKIP_GPU=1.
echo.
if defined MESHTOOLS_SKIP_GPU (
  echo MESHTOOLS_SKIP_GPU set -- skipping GPU acceleration ^(CPU-only install^).
  exit /b 0
)

echo Detecting NVIDIA GPU / CUDA version...
set "CUPY_PKG="
for /f "usebackq delims=" %%p in (`python detect_cuda.py`) do set "CUPY_PKG=%%p"

if defined CUPY_PKG (
  echo NVIDIA GPU detected -- installing GPU acceleration: !CUPY_PKG! + Warp
  "%UV%" pip install -r requirements-nvidia.txt || exit /b 1
  "%UV%" pip install "!CUPY_PKG!" || exit /b 1
  echo GPU acceleration installed.
) else (
  echo No NVIDIA GPU detected -- CPU-only install. Auto Retopo will run on the CPU.
)
exit /b 0


:error
echo.
echo Setup failed. See the messages above.
exit /b 1
