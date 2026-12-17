[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)]
  [string]$Python
)
$ErrorActionPreference = "Stop"

$commit = "cebb358dd78c089e8a392f449844f28eafcce363"
$shortCommit = $commit.Substring(0, 12)
$vendorRoot = Join-Path $env:LOCALAPPDATA "Academic-OS\vendor"
$destination = Join-Path $vendorRoot "wechat-readonly-mcp-$shortCommit"
$serverDir = Join-Path $destination "server"
$marker = Join-Path $destination "UPSTREAM_COMMIT.txt"
$required = @("crypto_engine.py", "wechat_store.py", "file_reader.py", "voice_engine.py")
$requirements = Join-Path $PSScriptRoot "requirements-wechat-readonly.txt"
$attachmentRequirements = Join-Path $PSScriptRoot "requirements-attachments.txt"

function Get-GitBlobSha1([string]$FilePath) {
  $bytes = [System.IO.File]::ReadAllBytes($FilePath)
  $header = [System.Text.Encoding]::ASCII.GetBytes(("blob {0}" -f $bytes.Length) + [char]0)
  $combined = New-Object byte[] ($header.Length + $bytes.Length)
  [System.Buffer]::BlockCopy($header, 0, $combined, 0, $header.Length)
  [System.Buffer]::BlockCopy($bytes, 0, $combined, $header.Length, $bytes.Length)
  $sha1 = [System.Security.Cryptography.SHA1]::Create()
  try {
    return (($sha1.ComputeHash($combined) | ForEach-Object { $_.ToString("x2") }) -join "")
  } finally {
    $sha1.Dispose()
  }
}

$expectedGitBlobs = @{
  "server/crypto_engine.py" = "90a5217675de71327c506b5c7082eeae6b37b1e0"
  "server/wechat_store.py" = "1a572d18cd41f589fa2bc8d5ab448d5b01d9374f"
  "server/file_reader.py" = "f3c3c11b3426c5277ce57a94f0ba90d4683b1402"
  "server/voice_engine.py" = "c3286423ed491df2a8eb99695a78dbab4c9291cb"
  "requirements.txt" = "59e1ba1127fd3181f62f9c93ca3dbdced67a5217"
  "LICENSE" = "0b9250fc61bef17a3b953eb77940e492c05dadec"
  "THIRD_PARTY_NOTICES.md" = "6180cc36165ca80aebf3e10bc7cc4386f1880c51"
}


function Test-NoReparsePoint([string]$Path) {
  if (!(Test-Path -LiteralPath $Path)) { return $false }
  $item = Get-Item -LiteralPath $Path -Force
  return (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0)
}

function Test-PinnedSource([string]$Root) {
  $server = Join-Path $Root "server"
  if (!(Test-Path -LiteralPath $Root -PathType Container) -or
      !(Test-NoReparsePoint $Root) -or
      !(Test-Path -LiteralPath $server -PathType Container) -or
      !(Test-NoReparsePoint $server)) {
    return $false
  }
  foreach ($relativePath in $expectedGitBlobs.Keys) {
    $filePath = Join-Path $Root ($relativePath -replace "/", "\")
    if (!(Test-Path -LiteralPath $filePath -PathType Leaf) -or
        !(Test-NoReparsePoint $filePath)) {
      return $false
    }
    if ((Get-GitBlobSha1 $filePath) -ne $expectedGitBlobs[$relativePath]) {
      return $false
    }
  }
  return $true
}


if (!(Test-Path -LiteralPath $Python -PathType Leaf)) {
  throw "未找到 Python 3.12 虚拟环境：$Python"
}
if (!(Test-Path -LiteralPath $requirements -PathType Leaf)) {
  throw "未找到固定读取引擎依赖清单。"
}
if (Test-Path -LiteralPath $vendorRoot) {
  if (!(Test-NoReparsePoint $vendorRoot)) {
    throw "本机 vendor 根目录不能是符号链接或目录联接。"
  }
}
if (Test-Path -LiteralPath $destination) {
  if (!(Test-NoReparsePoint $destination)) {
    throw "固定读取引擎目录不能是符号链接或目录联接。"
  }
}
$markerValid = $false
if ((Test-Path -LiteralPath $marker -PathType Leaf) -and (Test-NoReparsePoint $marker)) {
  $markerValid = ((Get-Content -LiteralPath $marker -Raw -ErrorAction SilentlyContinue).Trim() -eq $commit)
}
$installedSourceValid = Test-PinnedSource $destination
if (!(Test-Path -LiteralPath $serverDir -PathType Container) -or !$markerValid -or !$installedSourceValid -or
    @($required | Where-Object { !(Test-Path -LiteralPath (Join-Path $serverDir $_) -PathType Leaf) }).Count -gt 0) {
  New-Item -ItemType Directory -Path $vendorRoot -Force | Out-Null
  $tempRoot = Join-Path $env:TEMP ("wechat-readonly-" + [guid]::NewGuid().ToString("N"))
  $archive = Join-Path $tempRoot "source.zip"
  $extractRoot = Join-Path $tempRoot "extract"
  New-Item -ItemType Directory -Path $extractRoot -Force | Out-Null
  try {
    $url = "https://codeload.github.com/Sereneoned/wechat-readonly-mcp/zip/$commit"
    Write-Output "正在下载 wechat-readonly-mcp 固定提交 $shortCommit ..."
    Invoke-WebRequest -Uri $url -OutFile $archive -UseBasicParsing
    Expand-Archive -LiteralPath $archive -DestinationPath $extractRoot -Force
    $sourceRoot = Join-Path $extractRoot "wechat-readonly-mcp-$commit"
    $sourceServer = Join-Path $sourceRoot "server"
    if (!(Test-Path -LiteralPath $sourceServer -PathType Container)) {
      throw "下载的固定提交缺少 server 目录；拒绝安装。"
    }
    foreach ($relativePath in $expectedGitBlobs.Keys) {
      $filePath = Join-Path $sourceRoot ($relativePath -replace "/", "\")
      if (!(Test-Path -LiteralPath $filePath -PathType Leaf)) {
        throw "固定提交缺少文件：$relativePath"
      }
      $actualBlob = Get-GitBlobSha1 $filePath
      if ($actualBlob -ne $expectedGitBlobs[$relativePath]) {
        throw "固定提交文件校验失败：$relativePath"
      }
    }
    if (@($required | Where-Object { !(Test-Path -LiteralPath (Join-Path $sourceServer $_) -PathType Leaf) }).Count -gt 0) {
      throw "下载的固定提交缺少必需源码文件；拒绝安装。"
    }
    if (Test-Path -LiteralPath $destination) {
      Remove-Item -LiteralPath $destination -Recurse -Force
    }
    Move-Item -LiteralPath $sourceRoot -Destination $destination
    Set-Content -LiteralPath (Join-Path $destination "UPSTREAM_COMMIT.txt") -Value $commit -Encoding ASCII
    if (!(Test-PinnedSource $destination)) {
      throw "固定微信读取引擎安装后完整性校验失败。"
    }
  } finally {
    if (Test-Path -LiteralPath $tempRoot) {
      Remove-Item -LiteralPath $tempRoot -Recurse -Force
    }
  }
}

Write-Output "安装读取引擎运行依赖..."
& $Python -m pip install --disable-pip-version-check --requirement $requirements
if ($LASTEXITCODE -ne 0) {
  throw "wechat-readonly-mcp 核心依赖安装失败。"
}
if (Test-Path -LiteralPath $attachmentRequirements -PathType Leaf) {
  & $Python -m pip install --disable-pip-version-check --requirement $attachmentRequirements
  if ($LASTEXITCODE -ne 0) {
    throw "附件解析依赖安装失败。"
  }
}

Write-Output "读取引擎已安装：$serverDir"
Write-Output "上游仓库：https://github.com/Sereneoned/wechat-readonly-mcp"
Write-Output "固定提交：$commit"
Write-Output "本步骤不扫描微信账号、不提取密钥、不读取聊天内容。"
