@echo off
rem genstudio - command-line interface of the 3D Gen Studio desktop app (Windows).
rem
rem Runs resources\app\cli\genstudio.js on the app's own Electron runtime
rem (ELECTRON_RUN_AS_NODE), so no Node install is needed - the same way the app
rem runs its backend. Shipped as <install>\resources\bin\genstudio.cmd; the
rem installer puts that folder on PATH (build\cli-path.ps1).
rem
rem Requires a .cmd, not "3D Gen Studio.exe --cli": the exe is a GUI-subsystem
rem program, so a console never sees its output unless a batch file waits on it.
setlocal
set ELECTRON_RUN_AS_NODE=1
"%~dp0..\..\3D Gen Studio.exe" "%~dp0..\app\cli\genstudio.js" %*
exit /b %ERRORLEVEL%
