@echo off
rem Launcher for Windows (PowerShell / cmd): passes everything to the ctl script in Git Bash.
setlocal
set "GITBASH=%ProgramFiles%\Git\bin\bash.exe"
if not exist "%GITBASH%" (
	echo Git Bash not found: "%GITBASH%" 1>&2
	exit /b 1
)
"%GITBASH%" "%~dp0ctl" %*
