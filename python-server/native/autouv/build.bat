@echo off
:: Build autouv_native.dll into python-server\bin\win-x64\ (Windows).
:: Needs CMake >= 3.18 and Visual Studio 2019+ (or Build Tools) with the
:: "Desktop development with C++" workload. CMake's Visual Studio generator finds
:: the compiler on its own, so no Developer Command Prompt is needed.
:: Extra arguments go to the CMake configure step, e.g.
::   build.bat -DEIGEN_SOURCE_DIR=C:/src/eigen-3.4.0
setlocal
set "HERE=%~dp0"
if "%AUTOUV_BUILD_DIR%"=="" (set "BUILD_DIR=%HERE%build") else (set "BUILD_DIR=%AUTOUV_BUILD_DIR%")

cmake -S "%HERE%." -B "%BUILD_DIR%" -A x64 %* || exit /b 1
cmake --build "%BUILD_DIR%" --config Release --parallel || exit /b 1
endlocal
