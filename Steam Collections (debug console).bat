@echo off
title Steam Collections
cd /d "%~dp0"
node server.mjs
if errorlevel 1 pause
