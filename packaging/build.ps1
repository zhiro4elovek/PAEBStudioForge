$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot)
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+([-+][\w.-]+)?$') { throw 'Invalid version' }
$name = "Forge-$version-win-x64-Setup.exe"
$dist = (New-Item -ItemType Directory dist -Force).FullName
$temp = Join-Path $env:TEMP ("forge-build-"+[guid]::NewGuid())
$root = "$temp\bundle\payload"
Add-Type -AssemblyName System.IO.Compression.FileSystem
try {
  New-Item -ItemType Directory "$root\web","$root\tools" | Out-Null
  Copy-Item packaging\install.ps1,packaging\Shortcut.cs "$temp\bundle"
  Copy-Item packaging\update.ps1 $root
  foreach ($mod in 'agents','council','dispatcher','document','history','launch','limits','media','paths','runtime','reader','reader-worker','server','speech-model','speech-worker','speech','team','telegram') {
    Copy-Item "$mod.mjs" $root
  }
  Copy-Item package.json,package-lock.json,packaging\README.md,start.bat,stop.bat,telegram-setup.bat,telegram-start.bat,telegram-stop.bat,login.bat,login.mjs,packaging\check.mjs $root
  Copy-Item web\dispatcher.js,web\file-link.js,web\index.html,web\style.css,web\ui.js,web\voice.js,web\reader.js "$root\web"
  Copy-Item packaging\tools\package.json,packaging\tools\package-lock.json "$root\tools"
  foreach ($cmd in @{voice='speech-model'}.GetEnumerator()) {
    Set-Content "$root\$($cmd.Key).bat" @('@echo off','cd /d "%~dp0"',("node\node.exe "+$cmd.Value+".mjs"),'if errorlevel 1 pause') -Encoding ascii
  }
  & "$env:windir\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ /r:System.Windows.Forms.dll /r:System.Drawing.dll /win32icon:packaging\Forge.ico "/out:$root\Forge.exe" packaging\Launcher.cs
  if ($LASTEXITCODE) { throw 'Launcher compilation failed' }
  Copy-Item "$root\Forge.exe" . -Force -ErrorAction Continue
  [IO.Compression.ZipFile]::CreateFromDirectory("$temp\bundle","$temp\bundle.zip")
  & "$env:windir\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /platform:x64 /optimize+ /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll "/resource:$temp\bundle.zip,bundle" "/win32manifest:packaging\Setup.manifest" "/out:$temp\$name" packaging\Setup.cs
  if ($LASTEXITCODE) { throw 'Compilation failed' }
  Copy-Item "$temp\$name" $dist -Force
  $hash = (Get-FileHash "$dist\$name").Hash.ToLower()
  Set-Content "$dist\$name.sha256" "$hash  $name" -Encoding ascii
  Copy-Item packaging\README.md $dist -Force
  Compress-Archive -LiteralPath "$dist\$name","$dist\$name.sha256","$dist\README.md" -DestinationPath "$dist\$([IO.Path]::GetFileNameWithoutExtension($name)).zip" -Force
  Write-Host "$dist\$name"
} finally {
  if (Test-Path $temp) { Remove-Item -LiteralPath $temp -Recurse -Force }
}
