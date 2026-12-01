# 校序本机微信采集：使用已验证的 Python 3.12 虚拟环境，不依赖系统默认 Python。
# 仅加载微信工具源码；三方依赖从 py312-venv 读取，不再混用捆绑 deps。
param(
 [Parameter(Position=0)]
 [ValidateSet("setup","preview","sync","status","verify","ticktick-token","manage-enable","manage-disable","manage-groups","scheduled","attachments-setup")]
 [string]$Command="status"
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
 Write-Error "未找到校序 collector.py；请确认 integrations\wechat 目录及配套模块完整。"
 exit 1
}
# 覆盖父进程的旧 PYTHONPATH，确保不会加载 deps 中不匹配的原生扩展。
$env:PYTHONPATH=$toolDir
$wechatVersion = & $python -c "from wechat_cli.main import _VERSION; print(_VERSION)" 2>&1
$wechatVersionExitCode = $LASTEXITCODE
$wechatVersionText = ($wechatVersion | Out-String).Trim()
if($wechatVersionExitCode -ne 0 -or $wechatVersionText -ne "0.2.4"){
 Write-Error "wechat-cli-plus 版本不兼容：校序要求 0.2.4，当前版本为 $wechatVersionText。请按锁定提交重新安装。"
 exit 1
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
& $python $collector $Command
exit $LASTEXITCODE
