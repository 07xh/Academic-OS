# Install the upstream wechat-todo skills without replacing the existing wxcli toolchain.
# The upstream skill files are vendored verbatim under integrations/wechat/upstream.
# This script deliberately does not touch all_keys.json, config.json, wxcli.cmd,
# the Python environment, or any TickTick/MCP credential.

$ErrorActionPreference = "Stop"
$sourceRoot = Join-Path $PSScriptRoot "upstream\skills"
$homeDir = $env:USERPROFILE
$wxcli = Join-Path $homeDir ".wechat-cli\wxcli.cmd"

if (!(Test-Path -LiteralPath $wxcli -PathType Leaf)) {
    throw "未发现现有微信读取工具：$wxcli。请先完成 wechat-cli-plus 安装和本机授权。"
}

$targets = @()
$agentsRoot = Join-Path $homeDir ".agents"
$zcodeRoot = Join-Path $homeDir ".zcode"
$claudeRoot = Join-Path $homeDir ".claude"
if (Test-Path -LiteralPath $zcodeRoot) { $targets += (Join-Path $zcodeRoot "skills") }
if (Test-Path -LiteralPath $claudeRoot) { $targets += (Join-Path $claudeRoot "skills") }
if (Test-Path -LiteralPath $agentsRoot) { $targets += (Join-Path $agentsRoot "skills") }
if ($targets.Count -eq 0) { $targets += (Join-Path $agentsRoot "skills") }

foreach ($target in ($targets | Select-Object -Unique)) {
    New-Item -ItemType Directory -Force -Path $target | Out-Null
    foreach ($skill in @("wechat-todo", "wechat-local")) {
        $src = Join-Path $sourceRoot $skill
        $dst = Join-Path $target $skill
        if (!(Test-Path -LiteralPath $src -PathType Container)) {
            throw "上游 Skill 文件缺失：$src"
        }
        if (Test-Path -LiteralPath $dst) {
            Remove-Item -LiteralPath $dst -Recurse -Force
        }
        Copy-Item -LiteralPath $src -Destination $dst -Recurse -Force
    }
    Write-Host "已安装上游 Skill：$target" -ForegroundColor Green
}

Write-Host ""
Write-Host "已复用现有 wxcli；没有覆盖微信密钥、数据库配置或滴答 MCP 凭据。" -ForegroundColor Green
Write-Host "请在已配置滴答 MCP 的 AI Agent 中重载 Skills，然后运行：更新待办"
Write-Host "如果 Agent 尚未配置滴答 MCP，按上游 SKILL.md 的说明接入；不要把令牌提交到仓库。"
