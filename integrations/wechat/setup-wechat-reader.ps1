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

if (!(Test-Path -LiteralPath $Python -PathType Leaf)) {
  throw "未找到 Python 3.12 虚拟环境：$Python"
}
if (!(Test-Path -LiteralPath $requirements -PathType Leaf)) {
  throw "未找到固定读取引擎依赖清单。"
}
$markerValid = (Test-Path -LiteralPath $marker -PathType Leaf) -and
    ((Get-Content -LiteralPath $marker -Raw -ErrorAction SilentlyContinue).Trim() -eq $commit)
if (!(Test-Path -LiteralPath $serverDir -PathType Container) -or !$markerValid -or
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
    if (!(Test-Path -LiteralPath $sourceServer -PathType Container) -or
        @($required | Where-Object { !(Test-Path -LiteralPath (Join-Path $sourceServer $_) -PathType Leaf) }).Count -gt 0) {
      throw "下载的固定提交缺少必需源码文件；拒绝安装。"
    }
    if (Test-Path -LiteralPath $destination) {
      Remove-Item -LiteralPath $destination -Recurse -Force
    }
    Move-Item -LiteralPath $sourceRoot -Destination $destination
    Set-Content -LiteralPath (Join-Path $destination "UPSTREAM_COMMIT.txt") -Value $commit -Encoding ASCII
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
