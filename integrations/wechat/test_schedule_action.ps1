# Pure action classification test. Do not invoke schedule.ps1 or Windows Task Scheduler.
$ErrorActionPreference="Stop"
$path=Join-Path $PSScriptRoot "schedule.ps1"
$tokens=$null; $errors=$null
$ast=[System.Management.Automation.Language.Parser]::ParseFile($path,[ref]$tokens,[ref]$errors)
if ($errors.Count -ne 0) { throw "schedule.ps1 does not parse" }
$predicate={
  param($node)
  $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
    $node.Name -eq "Get-WeChatScheduleActionKind"
}
$definition=$ast.Find($predicate,$false)
if ($null -eq $definition) { throw "Missing pure scheduled-action classifier" }
. ([scriptblock]::Create($definition.Extent.Text))
$root='C:\Users\Fixture User\dorm-os\integrations\wechat'
$runner=$root+'\run.ps1'
$wrapper=$root+'\scheduled-run.ps1'
$exe='C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
$cases=@(
  @{Exec=$exe; Args="-NoProfile -File `"$runner`" scheduled"; Want="DirectScheduled"},
  @{Exec=$exe; Args="-NoProfile -File `"$wrapper`" run"; Want="Windowed"},
  @{Exec=$exe; Args="-File `"$runner`" sync"; Want="LegacySync"},
  @{Exec=$exe; Args='-File "C:\old\scheduled-run.ps1" run'; Want="Unknown"},
  @{Exec=$exe; Args="-File `"$runner`" preview"; Want="Unknown"},
  @{Exec=$exe; Args="-File `"$runner`" scheduled extra"; Want="Unknown"},
  @{Exec='C:\unrelated.exe'; Args="-File `"$runner`" scheduled"; Want="Unknown"},
  @{Exec=$exe; Args=$null; Want="Unknown"}
)
foreach ($case in $cases) {
  $got=Get-WeChatScheduleActionKind $case.Exec $case.Args $exe $runner $wrapper
  if ($got -ne $case.Want) { throw ("Expected " + $case.Want + "; got " + $got) }
}
Write-Output "8 WeChat scheduler classification cases passed; no task executed."
