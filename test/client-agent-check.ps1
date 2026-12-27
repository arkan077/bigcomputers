# Loads the functions of client-agent.ps1 without its window and runs them against a live relay.
param([int]$Port, [string]$Code)
$ErrorActionPreference = 'Stop'
$file = Join-Path (Split-Path $PSScriptRoot) 'client-agent.ps1'

# ParseFile decodes the file the way this PowerShell version does, so 5.1 also checks the encoding.
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors)
if ($errors.Count) { $errors | ForEach-Object { "line $($_.Extent.StartLineNumber): $($_.Message)" }; exit 1 }

$source = [regex]::Match($ast.Extent.Text, "(?s)-TypeDefinition @'\r?\n(.*?)\r?\n'@").Groups[1].Value
if (-not $source) { 'C# source not found'; exit 1 }
# The real class must compile. It is renamed so that a recorder can take its place.
Add-Type -TypeDefinition $source.Replace('RemoteSupportInput', 'RemoteSupportInputCompiled')
Add-Type -TypeDefinition @'
using System.Collections.Generic;
public static class RemoteSupportInput {
  public static List<string> Log = new List<string>();
  public static void Move(double x, double y) { Log.Add("move " + x.ToString("0.00", System.Globalization.CultureInfo.InvariantCulture)); }
  public static void Click(double x, double y, int button) { Log.Add("click"); }
  public static void KeyDown(string code) { Log.Add("down " + code); }
  public static void KeyUp(string code) { Log.Add("up " + code); }
  public static void ReleaseAllKeys() { Log.Add("release"); }
}
'@
$ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] }, $false) |
  Where-Object Name -ne 'Add-Label' | ForEach-Object { . ([scriptblock]::Create($_.Extent.Text)) }

function New-Stub { $s = [pscustomobject]@{ Enabled = $false; Text = '' }; $s | Add-Member ScriptMethod Stop {}; $s }
$timer = New-Stub; $inputTimer = New-Stub; $status = New-Stub; $connect = New-Stub; $disconnect = New-Stub; $consent = New-Stub; $approveButton = New-Stub
$script:approved = $false; $script:operatorPresent = $false; $script:pendingMove = $null; $script:recvText = [IO.MemoryStream]::new()
$script:ws = [Net.WebSockets.ClientWebSocket]::new(); $script:ws.Options.Proxy = $null
[void]$script:ws.ConnectAsync([Uri]"ws://127.0.0.1:$Port/ws", [Threading.CancellationToken]::None).GetAwaiter().GetResult()
Send-Message @{ type = 'client'; code = $Code } | Out-Null
Start-Receive

$clock = [Diagnostics.Stopwatch]::StartNew(); $sent = $false; $log = [RemoteSupportInput]::Log
while ($clock.Elapsed.TotalSeconds -lt 30 -and $script:ws) {
  Receive-Pending
  if ($approveButton.Enabled -and -not $sent) { if ($log.Count) { 'input before approval'; exit 1 }; Send-Message @{ type = 'approve' } | Out-Null; $sent = $true; $clock.Restart() }
  if ($log.Count -and $log[$log.Count - 1] -eq 'move 0.25') { break }
  Start-Sleep -Milliseconds 30
}
$seen = $log -join ','; "input calls: $($log.Count), after $($clock.ElapsedMilliseconds) ms"
if ($seen -notmatch '(^|,)move 1\.00,down KeyA,move 0\.25$') { "wrong order: $seen"; exit 1 }
if ($clock.Elapsed.TotalSeconds -gt 5) { 'too slow'; exit 1 }
Stop-Session 'done'
if ($script:ws -or $log[$log.Count - 1] -ne 'release') { 'disconnect did not clean up'; exit 1 }
exit 0
