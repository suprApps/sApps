@echo off
rem Opens the "Is my Seednode working?" page. A plain batch file: no PowerShell, no execution-policy change.
rem Live page when the Seednode answers on this computer, else the saved page (it turns red by itself when it is old).
curl.exe -s -f -m 2 -o nul http://127.0.0.1:4199/health
if errorlevel 1 (
  start "" "%ProgramData%\sApps\Seednode\status\status.html"
) else (
  start "" "http://127.0.0.1:4199/"
)
