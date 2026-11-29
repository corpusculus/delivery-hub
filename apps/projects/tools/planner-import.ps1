<#
.SYNOPSIS
Sends TFS work item progress and charged hours to Delivery Hub Projects in Jira (see ADMIN.md, "Imports from TFS and charged hours").

.DESCRIPTION
Runs on a Windows machine that can reach TFS. TFS work items whose title or tags contain a Jira key (e.g. "KAN-12 Login page")
set the progress of that Jira issue. Charged hours come from a CSV with the columns Issue, Person, Date (YYYY-MM-DD), Hours, Ref, Note.
With -HookUrl the data goes straight to the app; with -OutFile it is saved for upload in the planner (Import / Export -> TFS work items / charged hours).

.EXAMPLE
.\planner-import.ps1 -TfsUrl http://tfs:8080/tfs/DefaultCollection -TfsProject Grid -HookUrl $url -Token $token
.EXAMPLE
.\planner-import.ps1 -HoursCsv .\charged-hours.csv -HoursDelimiter ';' -HookUrl $url -Token $token
.EXAMPLE
.\planner-import.ps1 -TfsUrl http://tfs:8080/tfs/DefaultCollection -TfsProject Grid -HoursCsv .\charged-hours.csv -OutFile .\planner-import.json
#>
param(
  [string]$TfsUrl,
  [string]$TfsProject,
  [string]$Wiql = 'SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.ChangedDate] >= @today - 30',
  [string]$TfsPat,                 # personal access token; leave out to use your Windows login
  [string]$ApiVersion = '2.0',     # TFS 2015 and later
  [string]$HoursCsv,
  [string]$HoursDelimiter = ',',
  [string]$HookUrl,
  [string]$Token,
  [string]$OutFile,
  [string]$Source = 'TFS',
  [int]$BatchSize = 50
)
$ErrorActionPreference = 'Stop'
if (-not $HookUrl -and -not $OutFile) { throw 'Give -HookUrl and -Token to send the data, or -OutFile to save it for upload.' }
$workItems = @(); $hours = @()

if ($TfsUrl) {
  $auth = @{ UseDefaultCredentials = $true }
  if ($TfsPat) { $auth = @{ Headers = @{ Authorization = 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes(':' + $TfsPat)) } } }
  $query = Invoke-RestMethod -Method Post -Uri "$TfsUrl/$TfsProject/_apis/wit/wiql?api-version=$ApiVersion" -ContentType 'application/json' -Body (@{ query = $Wiql } | ConvertTo-Json) @auth
  $ids = @($query.workItems | ForEach-Object { $_.id })
  $fields = 'System.Id,System.Title,System.State,System.Tags,Microsoft.VSTS.Scheduling.CompletedWork,Microsoft.VSTS.Scheduling.RemainingWork'
  for ($i = 0; $i -lt $ids.Count; $i += 200) {
    $chunk = $ids[$i..([Math]::Min($i + 199, $ids.Count - 1))] -join ','
    foreach ($w in (Invoke-RestMethod -Uri "$TfsUrl/_apis/wit/workitems?ids=$chunk&fields=$fields&api-version=$ApiVersion" @auth).value) {
      $f = $w.fields
      $key = [regex]::Match("$($f.'System.Title') $($f.'System.Tags')", '\b[A-Z][A-Z0-9_]+-\d+\b')
      if (-not $key.Success) { continue }
      $workItems += [ordered]@{ issue = $key.Value; id = "$($w.id)"; state = $f.'System.State'
        completed = $f.'Microsoft.VSTS.Scheduling.CompletedWork'; remaining = $f.'Microsoft.VSTS.Scheduling.RemainingWork' }
    }
  }
  Write-Host "$($ids.Count) TFS work items read, $($workItems.Count) of them name a Jira issue."
}

if ($HoursCsv) {
  # Rows without a Ref are one worklog per issue, person and day. The app adds them up only within one batch, so add them up here.
  $byDay = [ordered]@{}; $read = 0
  foreach ($row in Import-Csv -Path $HoursCsv -Delimiter $HoursDelimiter) {
    $read++; $r = [ordered]@{ issue = $row.Issue; person = $row.Person; date = $row.Date; hours = $row.Hours; ref = $row.Ref; note = $row.Note }; $h = 0.0
    $number = [double]::TryParse(("$($row.Hours)".Trim() -replace ',', '.'), [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$h)
    if ("$($row.Ref)".Trim() -or -not $number) { $hours += $r; continue } # with a Ref, or hours the app will explain are wrong
    $k = "$($row.Issue)".Trim().ToUpper() + '|' + "$($row.Person)".Trim().ToLower() + '|' + "$($row.Date)".Trim()
    if ($byDay.Contains($k)) { $byDay[$k]['hours'] += $h } else { $r['hours'] = $h; $byDay[$k] = $r }
  }
  $hours += @($byDay.Values)
  Write-Host "$read rows of charged hours read, $($hours.Count) worklogs to send."
}

if ($OutFile) {
  [ordered]@{ source = $Source; workItems = @($workItems); hours = @($hours) } | ConvertTo-Json -Depth 5 | Set-Content -Path $OutFile -Encoding UTF8
  Write-Host "Saved $OutFile. Upload it in the planner: Import / Export -> TFS work items / charged hours."
}

if ($HookUrl) {
  foreach ($part in @(@{ name = 'workItems'; list = $workItems }, @{ name = 'hours'; list = $hours })) {
    for ($i = 0; $i -lt $part.list.Count; $i += $BatchSize) {
      $batch = @($part.list[$i..([Math]::Min($i + $BatchSize - 1, $part.list.Count - 1))])
      $body = @{ source = $Source; $part.name = $batch } | ConvertTo-Json -Depth 5
      try {
        $res = Invoke-RestMethod -Method Post -Uri $HookUrl -Headers @{ Authorization = "Bearer $Token" } -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body))
        Write-Host "$($part.name) $($i + 1)-$($i + $batch.Count):" ($res | ConvertTo-Json -Depth 5 -Compress)
      } catch {
        Write-Error "$($part.name) $($i + 1)-$($i + $batch.Count) failed: $($_.ErrorDetails.Message) $($_.Exception.Message)"
      }
    }
  }
}
