@echo off
rem Command line client. Lives in resources\bin of the installed application; add that folder to PATH to use it everywhere.
setlocal
set ELECTRON_RUN_AS_NODE=1
"%~dp0..\..\UploadDuck.exe" "%~dp0..\app.asar\dist\cli.cjs" %*
