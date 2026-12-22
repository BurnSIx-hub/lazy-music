# Lazy Music — сборка релиза для GitHub.
# Создаёт release\module.zip (модуль целиком, с yt-dlp.exe и deno.exe)
# и release\module.json (манифест для установки по ссылке в Foundry).
#
# Запуск:  powershell -ExecutionPolicy Bypass -File tools\pack-release.ps1

$ErrorActionPreference = 'Stop'
$root    = Split-Path $PSScriptRoot
$release = Join-Path $root 'release'

# 1. Бинарники: докачиваем, если их нет (в git они не хранятся)
& (Join-Path $root 'server\get-binaries.ps1')
if ($LASTEXITCODE) { throw 'Не удалось получить бинарники' }

# 2. Собираем содержимое во временную папку (без локальных данных)
$stage = Join-Path $env:TEMP 'lazy-music-release'
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory $stage | Out-Null
$exclude = @('.git', 'cache', 'release', 'tools')
Get-ChildItem $root | Where-Object { $exclude -notcontains $_.Name } |
    Copy-Item -Destination $stage -Recurse
Remove-Item (Join-Path $stage 'server\helper.log') -ErrorAction SilentlyContinue
Get-ChildItem $stage -Recurse -Filter '*cookies*' | Remove-Item -Force

# 3. Архив + манифест
New-Item -ItemType Directory -Force $release | Out-Null
$zipPath = Join-Path $release 'module.zip'
if (Test-Path $zipPath) { Remove-Item $zipPath }
# Не Compress-Archive: он пишет пути через «\», и на Linux и Mac Foundry
# развернул бы модуль одной кучей файлов
& "$env:SystemRoot\System32\tar.exe" -a -c -f $zipPath -C $stage (Get-ChildItem $stage).Name
if ($LASTEXITCODE) { throw 'Архив не собрался' }
Copy-Item (Join-Path $root 'module.json') (Join-Path $release 'module.json') -Force
Remove-Item $stage -Recurse -Force

$ver = (Get-Content (Join-Path $root 'module.json') -Raw | ConvertFrom-Json).version
Write-Host "Готово: $zipPath (версия $ver, $([math]::Round((Get-Item $zipPath).Length / 1MB)) МБ)"
Write-Host 'Дальше: создать релиз на GitHub и приложить module.zip и module.json.'
