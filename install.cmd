@echo off
rem Installs Varys from this folder on Windows, then starts its setup: double-click this file,
rem or run it in a terminal. It brings its own Node.js when there is none. See install.ps1.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
rem Keeps the window open on a failure, so what went wrong can be read.
if errorlevel 1 pause
