# Windows 本机微信读取：使用已验证的 Python 3.12 虚拟环境，不依赖系统默认 Python。
# 仅加载微信工具源码；三方依赖从 py312-venv 读取，不再混用捆绑 deps。
param(
 [Parameter(Position=0)]
 [ValidateSet("setup","cloud-setup","migrate-cloud","preview","audit","review","review-resolve","sync","status","verify","ticktick-token","manage-enable","manage-disable","manage-groups","scheduled","attachments-setup")]
 [string]$Command="status",
 [Parameter(Position=1)]
 [string]$ReviewKey
)
$ErrorActionPreference="Stop"
$homeCli=Join-Path $env:USERPROFILE ".wechat-cli"
$toolDir=Join-Path $homeCli "tool"
$python=Join-Path (Join-Path $homeCli "py312-venv") "Scripts\python.exe"
$collector=Join-Path $PSScriptRoot "collector.py"
if(!(Test-Path -LiteralPath (Join-Path $toolDir "entry.py") -PathType Leaf)){
 Write-Error "未找到微信读取工具。请先安装 wechat-cli-plus。"
 exit 1
}
if(!(Test-Path -LiteralPath $python -PathType Leaf)){
 Write-Error "未找到 py312-venv 虚拟环境。请先创建 Python 3.12 环境并安装 click、pycryptodome、zstandard。"
 exit 1
}
if(!(Test-Path -LiteralPath $collector -PathType Leaf)){
 Write-Error "未找到本机 collector.py；请确认 integrations\wechat 目录及配套模块完整。"
 exit 1
}
# 覆盖父进程的旧 PYTHONPATH，确保不会加载 deps 中不匹配的原生扩展。
$env:PYTHONPATH=$toolDir
# wechat-cli-plus 版本断言由 collector.py 在创建 AppContext、读取数据库前执行，避免额外启动一次 Python。
if($Command -eq "attachments-setup"){
 $requirements=Join-Path $PSScriptRoot "requirements-attachments.txt"
 if(!(Test-Path -LiteralPath $requirements -PathType Leaf)){
  Write-Error "未找到附件解析依赖清单。"
  exit 1
 }
 & $python -m pip install --disable-pip-version-check --requirement $requirements
 exit $LASTEXITCODE
}
if($Command -eq "scheduled"){
 # 仅后台定时采集降低 Python 进程优先级；手动 preview/sync 保持交互体验。
 $arguments = '"' + $collector + '" scheduled'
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