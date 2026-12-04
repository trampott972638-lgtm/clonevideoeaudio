@echo off
setlocal
cd /d "%~dp0"

git rev-parse --is-inside-work-tree >nul 2>&1
if errorlevel 1 goto erro

git remote get-url origin >nul 2>&1
if errorlevel 1 (
    git remote add origin https://github.com/trampott972638-lgtm/clonevideoeaudio
    if errorlevel 1 goto erro
) else (
    git remote set-url origin https://github.com/trampott972638-lgtm/clonevideoeaudio
    if errorlevel 1 goto erro
)

git add .
if errorlevel 1 goto erro

git diff --cached --quiet
if errorlevel 2 goto erro
if errorlevel 1 (
    git commit -m "Atualiza aplicativo e admin"
    if errorlevel 1 goto erro
)

git push -u origin HEAD:main
if errorlevel 1 goto erro

echo.
echo Arquivos enviados ao GitHub com sucesso.
echo Confira no Railway se uma nova implantacao foi iniciada.
pause
exit /b 0

:erro
echo.
echo FALHA: os arquivos nao foram enviados ao GitHub.
echo Confira a mensagem de erro acima. O deploy nao foi confirmado.
pause
exit /b 1
