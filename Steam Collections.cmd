@echo off
rem Starts the tool with no console window and opens it as an app window.
rem If it's already running, this just brings up the window.
cd /d "%~dp0"
start "" /b conhost.exe --headless node.exe server.mjs --background
