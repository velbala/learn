@echo off
rem Starts the study page. Double-click this file, or run it from a terminal.
cd /d "%~dp0..\.."
node ".pi\app\server.mjs"
pause
