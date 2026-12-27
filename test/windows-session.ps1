# Full session on this Windows computer: real server, real client window, simulated operator.
# It moves the mouse and types into its own window, so leave the computer alone while it runs.
param([string]$ScreenshotPath = '')
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$port = 8799
$url = "http://127.0.0.1:$port"
$env:SUPPORT_PORT = "$port"; $env:SUPPORT_OPERATOR_TOKEN = 'windows-test'; $env:NODE_ENV = 'development'
$server = Start-Process node -ArgumentList 'server.js' -WorkingDirectory $root -PassThru -WindowStyle Hidden
$work = Join-Path ([IO.Path]::GetTempPath()) ('maanah-' + [guid]::NewGuid()); New-Item -ItemType Directory $work | Out-Null
$operator = $null; $client = $null
try {
  for ($i = 0; $i -lt 50; $i++) { try { Invoke-RestMethod "$url/health" | Out-Null; break } catch { Start-Sleep -Milliseconds 200 } }
  $code = (Invoke-RestMethod -Method Post "$url/api/session").code
  # The customer's real download, with only the final ShowDialog replaced by a driver that presses the buttons.
  $agent = Join-Path $work 'agent.ps1'
  Invoke-WebRequest "$url/client-agent.ps1?code=$code" -OutFile $agent -UseBasicParsing
  $text = [IO.File]::ReadAllText($agent)
  $marker = '[void]$form.ShowDialog()'
  if (-not $text.Contains($marker)) { throw 'ShowDialog line not found' }
  $driver = @'
$form.StartPosition='Manual';$form.Location=[Drawing.Point]::new(0,0);$form.TopMost=$true
$probe=[Windows.Forms.Form]::new();$probe.StartPosition='Manual';$probe.TopMost=$true;$probe.FormBorderStyle='None'
$area=[Windows.Forms.Screen]::PrimaryScreen.Bounds;$probe.Size=[Drawing.Size]::new(200,120);$probe.Location=[Drawing.Point]::new($area.Width-200,$area.Height-120);$probe.BackColor=[Drawing.Color]::Red
$box=[Windows.Forms.TextBox]::new();$box.Location=[Drawing.Point]::new(50,20);$box.Width=100;$probe.Controls.Add($box)
$report=Join-Path $PSScriptRoot 'report.txt'
$drive=[Windows.Forms.Timer]::new();$drive.Interval=200;$script:started=$false
$drive.Add_Tick({
  if(-not $script:started){$script:started=$true;$consent.Checked=$true;$connect.PerformClick()}
  elseif($approveButton.Enabled){$approveButton.PerformClick()}
  $small=Get-ScreenJpeg 640
  [IO.File]::WriteAllText($report,(@{text=$box.Text;x=[Windows.Forms.Cursor]::Position.X;y=[Windows.Forms.Cursor]::Position.Y;w=$area.Width;h=$area.Height;status=$status.Text;admin=$isAdmin;approved=$script:approved;small=$small.data;smallWidth=$small.width}|ConvertTo-Json))
  if(Test-Path (Join-Path $PSScriptRoot 'disconnect')){$drive.Stop();$disconnect.PerformClick();[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'disconnected'),$status.Text);$form.Close()}
})
$form.Add_Shown({$probe.Show();$drive.Start()})
[void]$form.ShowDialog()
'@
  [IO.File]::WriteAllText($agent, $text.Replace($marker, $driver), [Text.UTF8Encoding]::new($true))
  $client = Start-Process powershell.exe -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$agent`"" -PassThru -RedirectStandardError (Join-Path $work 'err.txt') -RedirectStandardOutput (Join-Path $work 'out.txt')

  $none = [Threading.CancellationToken]::None
  $operator = [Net.WebSockets.ClientWebSocket]::new()
  [void]$operator.ConnectAsync([Uri]"ws://127.0.0.1:$port/ws", $none).GetAwaiter().GetResult()
  function Send($o) { $b = [Text.Encoding]::UTF8.GetBytes(($o | ConvertTo-Json -Compress)); [void]$operator.SendAsync([ArraySegment[byte]]::new($b), 'Text', $true, $none).GetAwaiter().GetResult() }
  function Read-Message {
    $buffer = [byte[]]::new(65536); $all = [IO.MemoryStream]::new()
    do {
      $task = $operator.ReceiveAsync([ArraySegment[byte]]::new($buffer), $none)
      if (-not $task.Wait(30000)) { throw "no message from the client. $(Get-Content (Join-Path $work 'err.txt') -Raw)" }
      $all.Write($buffer, 0, $task.Result.Count)
    } until ($task.Result.EndOfMessage)
    [Text.Encoding]::UTF8.GetString($all.ToArray()) | ConvertFrom-Json
  }
  function Read-Report { for ($i = 0; $i -lt 20; $i++) { try { return [IO.File]::ReadAllText((Join-Path $work 'report.txt')) | ConvertFrom-Json } catch { Start-Sleep -Milliseconds 100 } }; throw 'no report' }
  function Assert($ok, $what) { if (-not $ok) { throw "FAILED: $what" }; "ok: $what" }
  Add-Type -AssemblyName System.Drawing
  function Test-RedCorner([string]$data) {
    $image = [Drawing.Bitmap]::new([IO.MemoryStream]::new([Convert]::FromBase64String($data)))
    $p = $image.GetPixel($image.Width - 4, $image.Height - 4); $image.Dispose(); $p.R -gt 200 -and $p.G -lt 80 -and $p.B -lt 80
  }

  Start-Sleep -Seconds 4
  Assert (-not (Read-Report).approved) 'nothing is shared before approval'
  Send @{ type = 'operator'; token = 'windows-test'; code = $code }
  do { $m = Read-Message } until ($m.type -eq 'frame')
  $m = Read-Message; while ($m.type -ne 'frame') { $m = Read-Message }
  if ($ScreenshotPath) { [IO.File]::WriteAllBytes($ScreenshotPath, [Convert]::FromBase64String($m.data)) }
  $r = Read-Report
  "screen $($r.w)x$($r.h), frame $($m.width)x$($m.height), admin $($r.admin), PowerShell $((Get-Item "$PSHOME\powershell.exe" -ErrorAction SilentlyContinue).VersionInfo.ProductVersion)"
  Assert (Test-RedCorner $m.data) 'the frame reaches the bottom right corner of the screen'
  Assert ($r.smallWidth -eq 640 -and (Test-RedCorner $r.small)) 'a scaled frame still shows the whole screen'

  for ($i = 1; $i -le 200; $i++) { Send @{ type = 'input'; action = 'move'; x = $i / 400; y = 0.5 } }
  $x = ($r.w - 100) / ($r.w - 1); $y = ($r.h - 90) / ($r.h - 1)
  Send @{ type = 'input'; action = 'click'; x = $x; y = $y; button = 0 }
  foreach ($k in 'KeyA', 'Digit7') { Send @{ type = 'input'; action = 'keyDown'; code = $k }; Send @{ type = 'input'; action = 'keyUp'; code = $k } }
  Start-Sleep -Seconds 3
  $r = Read-Report
  Assert ([Math]::Abs($r.x - ($r.w - 100)) -le 2 -and [Math]::Abs($r.y - ($r.h - 90)) -le 2) "the click lands where it was aimed ($($r.x),$($r.y))"
  Assert ($r.text.Length -eq 2 -and $r.text.EndsWith('7')) "two keys arrive within 3 seconds after 200 mouse moves ('$($r.text)')"

  # The operator drops and another one takes over: the customer has to press the button again.
  $operator.Abort(); $operator.Dispose(); Start-Sleep -Seconds 1
  $operator = [Net.WebSockets.ClientWebSocket]::new()
  [void]$operator.ConnectAsync([Uri]"ws://127.0.0.1:$port/ws", $none).GetAwaiter().GetResult()
  Send @{ type = 'operator'; token = 'windows-test'; code = $code }
  $m = Read-Message; Assert ($m.state -eq 'waiting_for_consent') 'a second operator has to wait for a new approval'
  do { $m = Read-Message } until ($m.type -eq 'frame')
  Assert $true 'the second operator sees the screen after the new approval'

  New-Item (Join-Path $work 'disconnect') | Out-Null
  do { $m = Read-Message } until ($m.type -eq 'state' -and $m.state -eq 'ended')
  Assert $true 'the disconnect button ends the session for the operator'
  Assert ($client.WaitForExit(10000)) 'the client window closes'
  Start-Sleep -Seconds 32
  Assert (-not $server.HasExited) 'the server is still up after its cleanup'
} finally {
  if ($operator) { $operator.Dispose() }
  if ($client -and -not $client.HasExited) { $client.Kill() }
  if (-not $server.HasExited) { $server.Kill() }
  Get-Content (Join-Path $work 'err.txt') -ErrorAction SilentlyContinue
  Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
}
