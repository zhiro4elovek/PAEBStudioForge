param([switch]$TestOnly)
$ErrorActionPreference = 'Stop'
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Запустите Forge Setup от имени администратора.'
}
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$base = Join-Path $env:LOCALAPPDATA 'Programs\Forge'
if ($TestOnly) { $base = $PSScriptRoot }
$app = Join-Path $base 'app'
if (!(Test-Path "$env:SystemRoot\System32\tar.exe")) { throw 'Windows 10 1803+ or Windows 11 required.' }
if (!$TestOnly) {
  Write-Host 'Forge для Windows x64. Для установки нужен интернет. Закройте Forge перед обновлением.'
  Write-Host 'Агенты имеют полный доступ к файлам и командам пользователя. Открывайте только доверенные проекты.'
  if ((Read-Host 'Enter — установить, Q — отмена') -eq 'q') { exit 0 }
  if ([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains 4387) { throw 'Порт 4387 занят. Остановите Forge и повторите установку.' }
}
$stage = Join-Path $base ('stage-'+[guid]::NewGuid().ToString('N').Substring(0,10))
New-Item -ItemType Directory -Path $stage | Out-Null
function Get-Archive($url,$sha,$name) {
  Write-Host "Загрузка $name ..."
  $file = "$stage\$name.zip"
  if ($name -eq 'git') { $file = "$stage\PortableGit.exe" }
  & "$env:SystemRoot\System32\curl.exe" -fLsS --retry 3 --output $file $url
  if ($LASTEXITCODE -or (Get-FileHash $file).Hash -ne $sha) { throw "Ошибка загрузки или SHA256: $name" }
  New-Item -ItemType Directory "$stage\$name" | Out-Null
  if ($name -eq 'git') {
    # PortableGit handles MSYS links on Windows without the symlink privilege.
    $extract = Start-Process -FilePath $file -ArgumentList ('-y -o"' + $stage + '\git"') -WindowStyle Hidden -PassThru -Wait
    if ($extract.ExitCode -ne 0) { throw "Ошибка распаковки PortableGit ($($extract.ExitCode))" }
  } else {
    & "$env:SystemRoot\System32\tar.exe" -xf $file -C "$stage\$name"
    if ($LASTEXITCODE) { throw "Ошибка распаковки $name" }
  }
  Remove-Item -LiteralPath $file
}
try {
  Copy-Item "$PSScriptRoot\payload\*" -Destination $stage -Recurse
  Get-Archive 'https://nodejs.org/dist/v24.24.0/node-v24.24.0-win-x64.zip' '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc' runtime
  Move-Item -LiteralPath "$stage\runtime\node-v24.24.0-win-x64" -Destination "$stage\node"
  Get-Archive 'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/PortableGit-2.56.1.2-64-bit.7z.exe' '61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391' git
  Get-Archive 'https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip' 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd' media
  Move-Item -LiteralPath "$stage\media\ffmpeg-9.1-essentials_build\bin\ffmpeg.exe" -Destination "$stage\node\ffmpeg.exe"
  $env:Path = "$stage\node;$stage\git\cmd;$env:Path"
  foreach ($dir in @($stage,"$stage\tools")) {
    Push-Location $dir
    try {
      & "$stage\node\node.exe" "$stage\node\node_modules\npm\bin\npm-cli.js" ci --ignore-scripts --include=optional --no-fund --no-audit
      if ($LASTEXITCODE) { throw "npm ci failed: $dir" }
    } finally { Pop-Location }
  }
  Push-Location $stage
  try {
    & "$stage\node\node.exe" check.mjs
    if ($LASTEXITCODE) { throw 'Проверка компонентов не пройдена.' }
    if (!$TestOnly) {
      & "$stage\node\node.exe" speech-model.mjs
      if ($LASTEXITCODE) { Write-Warning 'Голосовой ввод недоступен. Повторите загрузку через Forge Voice.' }
    }
  } finally { Pop-Location }
  if ($TestOnly) { exit 0 }
  $backup = Join-Path $base ('old-'+[guid]::NewGuid())
  if (Test-Path $app) {
    if (!(Test-Path "$app\check.mjs")) { throw "Каталог уже используется: $app" }
    Move-Item -LiteralPath $app -Destination $backup
  }
  try { Move-Item -LiteralPath $stage -Destination $app }
  catch {
    if (Test-Path $backup) { Move-Item -LiteralPath $backup -Destination $app }
    throw
  }
  if (Test-Path $backup) { Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction Continue }
  Add-Type -Path "$PSScriptRoot\Shortcut.cs"
  $menu = Join-Path ([Environment]::GetFolderPath('Programs')) 'Forge'
  New-Item -ItemType Directory -Force $menu | Out-Null
  foreach ($folder in @($menu, [Environment]::GetFolderPath('DesktopDirectory'))) {
    [ForgeShortcut]::Save("$folder\Forge.lnk", "$app\Forge.exe", $app, 'Управление Forge и Telegram')
  }
  foreach ($entry in @{'Forge Stop'='stop';'Forge Login'='login';'Forge Voice'='voice';'Forge Telegram'='telegram-setup'}.GetEnumerator()) {
    [ForgeShortcut]::Save("$menu\$($entry.Key).lnk", "$app\$($entry.Value).bat", $app, $entry.Key)
  }
  Set-Location $app
  & "$app\login.bat"
  & "$app\start.bat"
} finally {
  if (Test-Path $stage) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction Continue }
}


