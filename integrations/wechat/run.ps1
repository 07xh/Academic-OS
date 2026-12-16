# Windows 本机微信读取：使用固定 Python 3.12 虚拟环境。
# 微信数据库解密、WAL 和消息解析由固定提交的 wechat-readonly-mcp 负责。
param(
  [Parameter(Position=0)]
  [ValidateSet("setup","cloud-setup","migrate-cloud","preview","audit","review","review-resolve","sync","status","verify","ticktick-token","manage-enable","manage-disable","manage-groups","scheduled","attachments-setup","reader-setup")]
  [string]$Command="status",
  [Parameter(Position=1)]
  [string]$ReviewKey
)
$ErrorActionPreference="Stop"

$homeCli=Join-Path $env:USERPROFILE ".wechat-cli"
$python=Join-Path (Join-Path $homeCli "py312-venv") "Scripts\python.exe"
$collector=Join-Path $PSScriptRoot "collector.py"
$readerCommit="cebb358dd78c"
$readerRoot=Join-Path $env:LOCALAPPDATA "Academic-OS\vendor"
$readerServerDir=Join-Path (Join-Path $readerRoot "wechat-readonly-mcp-$readerCommit") "server"

if(!(Test-Path -LiteralPath $python -PathType Leaf)){
  Write-Error "未找到 py312-venv 虚拟环境。请先创建 Python 3.12 环境。"
  exit 1
}
if(!(Test-Path -LiteralPath $collector -PathType Leaf)){
  Write-Error "未找到本机 collector.py；请确认 integrations\wechat 目录及配套模块完整。"
  exit 1
}

if($Command -eq "reader-setup"){
  $setupScript=Join-Path $PSScriptRoot "setup-wechat-reader.ps1"
  if(!(Test-Path -LiteralPath $setupScript -PathType Leaf)){
    Write-Error "未找到固定微信读取引擎安装脚本。"
    exit 1
  }
  & $setupScript -Python $python
  exit $LASTEXITCODE
}

if($Command -eq "attachments-setup"){
  $requirements=Join-Path $PSScriptRoot "requirements-attachments.txt"
  if(!(Test-Path -LiteralPath $requirements -PathType Leaf)){
    Write-Error "未找到附件解析依赖清单。"
    exit 1
  }
  & $python -m pip install --disable-pip-version-check --requirement $requirements
  exit $LASTEXITCODE
}

$readerRequired=@("preview","audit","sync","scheduled")
if($readerRequired -contains $Command){
  if(!(Test-Path -LiteralPath (Join-Path $readerServerDir "wechat_store.py") -PathType Leaf)){
    Write-Error "未安装固定版本的 wechat-readonly-mcp。请先运行：.\run.ps1 reader-setup"
    exit 1
  }
  $env:WECHAT_READONLY_SOURCE_DIR=$readerServerDir
  # Keep the source tree first; the adapter imports the pinned upstream modules by their module names.
  $env:PYTHONPATH = ($readerServerDir + ";" + $PSScriptRoot)
}else{
  $env:PYTHONPATH=$PSScriptRoot
}

$scheduledCommand = $readerRequired[3]
if ($Command -eq $scheduledCommand) {
  # 仅后台定时采集降低 Python 进程优先级；手动 preview/sync 保持交互体验。
  $quote = [string][char]34
  $arguments = $quote + $collector + $quote + " " + $scheduledCommand
  $process = Start-Process -FilePath $python -ArgumentList $arguments -WorkingDirectory $PSScriptRoot -NoNewWindow -PassThru
  # Windows PowerShell 5.1 needs a retained process handle to read ExitCode.
  $null = $process.Handle
  try {
    if(-not $process.HasExited){
      $process.PriorityClass = [System.Diagnostics.ProcessPriorityClass]::BelowNormal
    }
  } catch {
    Write-Warning "无法设置后台采集优先级；本轮继续执行：$($_.Exception.Message)"
  }
  $process.WaitForExit()
  $exitCode = $process.ExitCode
  if ($null -eq $exitCode) {
    throw "Unable to read the WeChat collector process exit code."
  }
  exit $exitCode
}

$collectorArguments = @($collector, $Command)
if($ReviewKey){
  $collectorArguments += $ReviewKey
}
& $python @collectorArguments
exit $LASTEXITCODE
