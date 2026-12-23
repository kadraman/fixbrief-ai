#Requires -Version 5.1
<#
.SYNOPSIS
  Run fixbrief-ai against an existing pull request from your own machine.
  Nothing is posted to GitHub unless you pass -Post.

.EXAMPLE
  .\scripts\review-pr.ps1 1 -DryRun
  .\scripts\review-pr.ps1 1
  .\scripts\review-pr.ps1 1 -Post
  .\scripts\review-pr.ps1 https://github.com/OWNER/NAME/pull/1 -Provider anthropic -Model claude-sonnet-4-5
#>
[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [string]$PR,

  [string]$Repo = "",
  [switch]$DryRun,
  [switch]$Post,
  [string]$Out = "",
  [ValidateSet("", "openai", "anthropic")]
  [string]$Provider = "",
  [string]$Model = "",
  [string]$BaseUrl = "",
  [switch]$Help
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Show-Usage {
  @"
Usage:
  .\scripts\review-pr.ps1 <PR number | PR URL> [options]

Options:
  -Repo OWNER/NAME     repository (not needed inside a clone, or with a PR URL)
  -DryRun              show how the diff would be split; make no LLM calls
  -Post                post the review as a PR review; uploads fix-brief.md as a
                       secret gist and links it from the review body when present
  -Out DIR             output directory (default: .\fixbrief-ai-out\pr-<N>)
  -Provider NAME       openai | anthropic   (overrides LLM_PROVIDER)
  -Model NAME          model name           (overrides LLM_MODEL)
  -BaseUrl URL         API root             (overrides LLM_BASE_URL)
  -Help                show this help

Configuration comes from environment variables or a .env file next to this
repo's root (or in the current directory). See .env.example.

--Post keeps one marked PR comment (progress while running, then the cumulative
summary with the open/resolved findings and the checklist section), exactly like
the GitHub Action and scripts\review-pr.sh.

Requires: gh (authenticated), Node.js 22.6+, and for non-dry runs LLM_API_KEY + LLM_MODEL.
"@
}

function Die([string]$Message) {
  Write-Error "error: $Message"
  exit 1
}

function Test-Command([string]$Name) {
  return [bool](Get-Command $Name -ErrorAction SilentlyContinue)
}

function Import-DotEnv([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return }
  Get-Content -LiteralPath $Path | ForEach-Object {
    $line = $_.Trim()
    if ($line -eq "" -or $line.StartsWith("#")) { return }
    if ($line.StartsWith("export ")) { $line = $line.Substring(7).Trim() }
    $eq = $line.IndexOf("=")
    if ($eq -lt 1) { return }
    $key = $line.Substring(0, $eq).Trim()
    $val = $line.Substring($eq + 1).Trim()
    if ($val.Length -ge 2) {
      $q = $val[0]
      if (($q -eq [char]'"' -or $q -eq [char]"'") -and $val[-1] -eq $q) {
        $val = $val.Substring(1, $val.Length - 2)
      }
    }
    if ($key -notmatch '^[A-Za-z_][A-Za-z0-9_]*$') { return }
    $existing = [Environment]::GetEnvironmentVariable($key, "Process")
    if ([string]::IsNullOrEmpty($existing)) {
      Set-Item -Path "Env:$key" -Value $val
    }
  }
}

# Write UTF-8 without a BOM (Windows PowerShell 5.1's `>` redirect writes UTF-16).
function Write-Utf8([string]$Path, [string]$Text) {
  [System.IO.File]::WriteAllText($Path, $Text)
}

function Read-TextFile([string]$Path) {
  return [System.IO.File]::ReadAllText($Path)
}

# StrictMode forbids referencing missing properties; look them up instead.
function Get-JsonProperty($Object, [string]$Name) {
  if ($null -eq $Object) { return $null }
  $property = $Object.PSObject.Properties[$Name]
  if ($null -eq $property) { return $null }
  return $property.Value
}

function Read-JsonArray([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return @() }
  $raw = (Read-TextFile $Path).Trim()
  if (-not $raw) { return @() }
  try { return @(ConvertFrom-Json $raw) } catch { return @() }
}

function ConvertTo-JsonArray($Rows) {
  if ($null -eq $Rows -or @($Rows).Count -eq 0) { return "[]" }
  return (ConvertTo-Json -InputObject @($Rows) -Depth 8)
}

function ConvertTo-JsonObject($Row) {
  return (ConvertTo-Json -InputObject $Row -Depth 8)
}

# Fetch every page of a REST list endpoint as parsed rows. gh applies --jq per
# page on every version, so each item arrives as one compact JSON object per
# line. --slurp is deliberately not used: gh < 2.48.0 does not have it.
# Returns @{ ok = <call succeeded>; rows = @(<parsed items>) }.
function Get-GhPagedRows([string]$Endpoint) {
  $raw = (& gh api --paginate $Endpoint --jq ".[]" 2>$null | Out-String)
  $ok = ($LASTEXITCODE -eq 0)
  $rows = @()
  if ($ok) {
    foreach ($line in ($raw -split "\r?\n")) {
      $trimmed = $line.Trim()
      if (-not $trimmed) { continue }
      try { $rows += @(ConvertFrom-Json $trimmed) } catch { }
    }
  }
  return @{ ok = $ok; rows = $rows }
}

# Create or update the single marked PR comment, mirroring scripts/progress-comment.sh.
# Saves the previous comment body before this run's progress replaces it, so the
# final overview can tell which listed findings resolved since the last review.
# Returns the comment id, or "" when the comment could not be created.
function Publish-ProgressComment {
  param([string]$Repo, [string]$PR, [string]$OutDir, [string]$Root)
  $marker = '<!-- fixbrief-ai-progress -->'
  $scope = "full"
  $scopePath = Join-Path $OutDir "scope.txt"
  if (Test-Path -LiteralPath $scopePath) { $scope = (Read-TextFile $scopePath).Trim() }
  $diffPath = Join-Path $OutDir "pr.diff"
  $diffBytes = 0
  if (Test-Path -LiteralPath $diffPath) { $diffBytes = (Get-Item -LiteralPath $diffPath).Length }
  $body = "$marker`n## FixBrief AI review in progress`n`n" +
    "The review is running. It will update this comment as batches complete and replace it with the final status.`n`n" +
    "- Scope: ``$scope```n" +
    "- Diff sent for review: ``$diffBytes`` bytes`n"

  $existingId = ""
  $existingBody = $null
  try {
    $paged = Get-GhPagedRows "repos/$Repo/issues/$PR/comments"
    if ($paged.ok) {
      foreach ($row in $paged.rows) {
        $rowBody = [string](Get-JsonProperty $row "body")
        if ($rowBody.Contains($marker)) {
          $existingId = [string](Get-JsonProperty $row "id")
          $existingBody = $rowBody
        }
      }
    }
  } catch { $existingId = "" }

  $previousPath = Join-Path $OutDir "previous-body.md"
  if ($existingId) {
    # Keep the previous checklist section (with any agent notes) in the progress
    # body, so an interrupted or failed run does not lose it. When preservation
    # fails, leave the comment unchanged rather than dropping the checklist.
    $preserve = $false
    if ($null -ne $existingBody) {
      Write-Utf8 $previousPath $existingBody
      $checklistPath = Join-Path $OutDir "progress-checklist.md"
      & node --experimental-strip-types (Join-Path $Root "src\post-plan.ts") checklist-section `
        --body $previousPath --out $checklistPath 2>$null
      if ($LASTEXITCODE -eq 0) {
        $preserve = $true
        if (Test-Path -LiteralPath $checklistPath) {
          $section = (Read-TextFile $checklistPath).Trim()
          if ($section) { $body = "$body`n`n$section" }
        }
      }
    } else {
      Remove-Item -LiteralPath $previousPath -ErrorAction SilentlyContinue
    }
    if ($preserve) {
      & gh api --method PATCH "repos/$Repo/issues/comments/$existingId" -f "body=$body" 2>$null | Out-Null
      if ($LASTEXITCODE -ne 0) { return "" }
    } else {
      Write-Host "warning: could not preserve the previous checklist; leaving the comment unchanged."
    }
    Write-Utf8 (Join-Path $OutDir "progress-comment-id") "$existingId`n"
    Write-Host "Progress comment: $existingId"
    return $existingId
  }
  Remove-Item -LiteralPath $previousPath -ErrorAction SilentlyContinue
  $newId = (& gh api --method POST "repos/$Repo/issues/$PR/comments" -f "body=$body" --jq .id 2>$null | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $newId) { return "" }
  Write-Utf8 (Join-Path $OutDir "progress-comment-id") "$newId`n"
  Write-Host "Progress comment: $newId"
  return $newId
}

# Publish a body into the single PR comment: PATCH the progress comment when it
# exists, otherwise create one (already marked) so later steps can reuse it.
# Returns the comment id, or "" on failure; updates $ProgressId on creation.
function Publish-PrComment {
  param([string]$Repo, [string]$PR, [string]$OutDir, [string]$BodyFile, [ref]$ProgressId)
  $body = Read-TextFile $BodyFile
  $issuePath = Join-Path $OutDir "issue-comment.json"
  Write-Utf8 $issuePath (ConvertTo-JsonObject @{ body = $body })
  if ($ProgressId.Value) {
    & gh api --method PATCH "repos/$Repo/issues/comments/$($ProgressId.Value)" --input $issuePath 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) {
      Write-Utf8 (Join-Path $OutDir "pr-comment-id") "$($ProgressId.Value)`n"
      return $ProgressId.Value
    }
    Write-Host "::warning::Could not update PR comment $($ProgressId.Value)."
    return ""
  }
  $newId = (& gh api --method POST "repos/$Repo/issues/$PR/comments" --input $issuePath --jq .id 2>$null | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $newId) {
    Write-Host "::warning::Could not create the PR comment."
    return ""
  }
  $ProgressId.Value = $newId
  Write-Utf8 (Join-Path $OutDir "progress-comment-id") "$newId`n"
  Write-Utf8 (Join-Path $OutDir "pr-comment-id") "$newId`n"
  return $newId
}

function Write-ChecklistFile {
  param([string]$OutDir, [string]$ProgressId, [string]$BodyFile)
  $id = 0
  if (-not [int]::TryParse([string]$ProgressId, [ref]$id) -or $id -le 0) {
    Write-Utf8 (Join-Path $OutDir "checklist-comment.json") (ConvertTo-JsonObject @{ body = (Read-TextFile $BodyFile) })
    return
  }
  Write-Utf8 (Join-Path $OutDir "checklist-comment.json") (ConvertTo-JsonObject @{ id = $id; body = (Read-TextFile $BodyFile) })
}

# Assemble overview-comment.json, mirroring the build_overview function in
# scripts/review-pr.sh. Returns $true when the overview was built.
function Build-OverviewComment {
  param([string]$Root, [string]$OutDir, [string]$PayloadPath, [string]$Repo, [string]$PR,
         [string]$CommentIdFile, [string]$ReviewId, [string]$BriefUrl, [bool]$WithInline)
  $nodeArgs = @("--experimental-strip-types", (Join-Path $Root "src\post-plan.ts"), "overview")
  if (-not $ReviewId -and (Test-Path -LiteralPath (Join-Path $OutDir "comment.md"))) {
    # create-review failed; comment.md already holds the overview and the checklist.
    $nodeArgs += @("--body", (Join-Path $OutDir "comment.md"))
  } else {
    $nodeArgs += @("--payload", $PayloadPath, "--checklist", (Join-Path $OutDir "checklist-plan.json"))
    if ($WithInline) {
      # The pending review's own comments are appended verbatim; exclude them
      # from the open-findings list because the review is deleted afterwards.
      $nodeArgs += @("--with-inline", "--drop-posted", (Join-Path $OutDir "review-comments.json"))
    }
  }
  $nodeArgs += @(
    "--brief-url", $BriefUrl, "--repo", $Repo, "--pr", $PR,
    "--threads", (Join-Path $OutDir "existing-review.json"),
    "--posted", (Join-Path $OutDir "posted-comments.json"),
    "--progress-id", $CommentIdFile,
    "--out", (Join-Path $OutDir "overview-comment.json")
  )
  $previousPath = Join-Path $OutDir "previous-body.md"
  if (Test-Path -LiteralPath $previousPath) { $nodeArgs += @("--previous-body", $previousPath) }
  & node @nodeArgs
  return ($LASTEXITCODE -eq 0)
}

# PATCH the built overview into the single PR comment, or post a new comment.
# Returns $true when the overview is published.
function Publish-OverviewComment {
  param([string]$Repo, [string]$PR, [string]$OutDir)
  $row = ConvertFrom-Json (Read-TextFile (Join-Path $OutDir "overview-comment.json"))
  $body = [string](Get-JsonProperty $row "body")
  Write-Utf8 (Join-Path $OutDir "overview-body.md") $body
  $idFile = Join-Path $OutDir "pr-comment-id"
  $rowId = Get-JsonProperty $row "id"
  if ($rowId) { Write-Utf8 $idFile "$([string]$rowId)`n" }
  $issuePath = Join-Path $OutDir "issue-comment.json"
  Write-Utf8 $issuePath (ConvertTo-JsonObject @{ body = $body })
  $commentId = ""
  if (Test-Path -LiteralPath $idFile) { $commentId = (Read-TextFile $idFile).Trim() }
  if ($commentId) {
    & gh api --method PATCH "repos/$Repo/issues/comments/$commentId" --input $issuePath 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) {
      Write-Host "Updated the review comment $commentId."
      return $true
    }
    Write-Host "warning: could not update the review comment $commentId; posting a new comment instead."
  }
  $newId = (& gh api --method POST "repos/$Repo/issues/$PR/comments" --input $issuePath --jq .id 2>$null | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $newId) { return $false }
  Write-Utf8 $idFile "$newId`n"
  Write-Host "Posted the review comment $newId."
  return $true
}

if ($Help -or [string]::IsNullOrWhiteSpace($PR)) {
  Show-Usage
  if ($Help) { exit 0 }
  exit 1
}

$Here = $PSScriptRoot
$Root = Split-Path -Parent $Here

if ($Provider) { $env:LLM_PROVIDER = $Provider }
if ($Model) { $env:LLM_MODEL = $Model }
if ($BaseUrl) { $env:LLM_BASE_URL = $BaseUrl }

if ($PR -match 'github\.com/([^/]+/[^/]+)/pull/([0-9]+)') {
  $Repo = $Matches[1]
  $PR = $Matches[2]
}
if ($PR -notmatch '^[0-9]+$') {
  Die "PR must be a number or a GitHub PR URL"
}

if (-not (Test-Command "gh")) { Die "GitHub CLI (gh) not found: https://cli.github.com" }
if (-not (Test-Command "node")) { Die "Node.js 22+ not found" }

$nodeMajor = [int](node -p "process.versions.node.split('.')[0]")
$nodeMinor = [int](node -p "process.versions.node.split('.')[1]")
if (($nodeMajor * 10000 + $nodeMinor) -lt 220006) {
  Die "Node.js 22.6+ is required for the TypeScript runtime"
}

Import-DotEnv (Join-Path (Get-Location) ".env")
Import-DotEnv (Join-Path $Root ".env")

if (-not $DryRun) {
  if ([string]::IsNullOrWhiteSpace($env:LLM_API_KEY)) {
    Die "LLM_API_KEY is not set (put it in .env or export it)"
  }
  if ([string]::IsNullOrWhiteSpace($env:LLM_MODEL)) {
    Die "LLM_MODEL is not set (put it in .env, export it, or use -Model)"
  }
}

$ghRepoArgs = @()
if ($Repo) { $ghRepoArgs = @("--repo", $Repo) }

Write-Host "Fetching PR #$PR ..."
try {
  $metaArgs = @("pr", "view", $PR) + $ghRepoArgs + @("--json", "number,title,body,headRefName,baseRefName,headRefOid,url")
  $MetaJson = (& gh @metaArgs | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($MetaJson)) { throw "gh exited $LASTEXITCODE" }
  $Meta = $MetaJson | ConvertFrom-Json
} catch {
  Die "could not read PR #$PR (check the number, -Repo, and 'gh auth status')"
}

$Title = [string]$Meta.title
$Body = [string]$Meta.body
$Head = [string]$Meta.headRefName
$Base = [string]$Meta.baseRefName
$Url = [string]$Meta.url
$HeadSha = [string]$Meta.headRefOid
if (-not $Repo) {
  if ($Url -match 'https?://[^/]+/([^/]+/[^/]+)/pull/') { $Repo = $Matches[1] }
}

if (-not $Out) { $Out = Join-Path (Get-Location) "fixbrief-ai-out\pr-$PR" }
New-Item -ItemType Directory -Force -Path $Out | Out-Null

Write-Host "  $Repo #${PR}: $Title"
Write-Host "  $Head -> $Base"

$diffPath = Join-Path $Out "pr.diff"
$diffErr = Join-Path $Out "gh-diff.err"
$diffOk = $true
try {
  # Avoid PowerShell's `>` redirect (UTF-16 on Windows PowerShell 5.1).
  $diffArgs = @("pr", "diff", $PR) + $ghRepoArgs
  $diffText = & gh @diffArgs 2>$diffErr | Out-String
  if ($LASTEXITCODE -ne 0) {
    $diffOk = $false
  } else {
    # Out-String joins with CRLF; normalize to LF so hunk parsing matches Unix diffs.
    $diffText = $diffText -replace "`r`n", "`n" -replace "`r", "`n"
    [System.IO.File]::WriteAllText($diffPath, $diffText)
  }
} catch {
  $diffOk = $false
}

if (-not $diffOk) {
  $errPreview = ""
  if (Test-Path -LiteralPath $diffErr) {
    $errPreview = (Get-Content -LiteralPath $diffErr -Raw -ErrorAction SilentlyContinue)
    if ($errPreview.Length -gt 200) { $errPreview = $errPreview.Substring(0, 200) }
  }
  Write-Host "  gh pr diff failed: $errPreview"
  git rev-parse --git-dir 1>$null 2>$null
  if ($LASTEXITCODE -eq 0) {
    Write-Host "  falling back to a local git diff (needs 'origin' to be this repo) ..."
    & git fetch --quiet origin "pull/$PR/head:refs/fixbrief-ai/pr-$PR"
    if ($LASTEXITCODE -ne 0) { Die "git fetch of the PR head failed" }
    & git fetch --quiet origin $Base
    if ($LASTEXITCODE -ne 0) { Die "git fetch of base branch '$Base' failed" }
    $diffText = & git diff --no-color "origin/$Base...refs/fixbrief-ai/pr-$PR" | Out-String
    [System.IO.File]::WriteAllText($diffPath, $diffText)
  } else {
    Die "could not fetch the diff; run this inside a clone of $Repo to enable the git fallback"
  }
}

$diffBytes = (Get-Item -LiteralPath $diffPath).Length
Write-Host "  diff: $diffBytes bytes"

# -Post keeps one marked PR comment (progress while running, then the cumulative
# overview), exactly like the GitHub Action; create it before the review so the
# live progress updates land there.
$ProgressId = ""
if ($Post -and -not $DryRun) {
  if ([string]::IsNullOrWhiteSpace($env:GH_TOKEN)) {
    $token = (& gh auth token 2>$null | Out-String).Trim()
    if ($token) { $env:GH_TOKEN = $token }
  }
  $ProgressId = Publish-ProgressComment -Repo $Repo -PR $PR -OutDir $Out -Root $Root
  if ($ProgressId) {
    $env:FIXBRIEF_PROGRESS_COMMENT_FILE = Join-Path $Out "progress-comment-id"
  } else {
    Write-Host "  warning: could not create the progress comment; the overview will be posted as a new comment"
  }
}

$nodeArgs = @(
  "--experimental-strip-types", (Join-Path $Root "src\fixbrief-ai.ts"),
  "--diff", $diffPath, "--out-dir", $Out,
  "--title", $Title, "--body", $Body, "--pr", $PR, "--repo", $Repo, "--head", $Head, "--base", $Base
)
if ($DryRun) { $nodeArgs += "--dry-run" }

Write-Host ""
& node @nodeArgs
if ($LASTEXITCODE -ne 0) {
  Die "review failed (exit $LASTEXITCODE); see output above"
}

if ($DryRun) { exit 0 }

Write-Host ""
Write-Host "================ review ================"
Get-Content -LiteralPath (Join-Path $Out "review.md") -Raw | Write-Host
Write-Host "========================================"
Write-Host ""
Write-Host "Review:     $(Join-Path $Out 'review.md')"
$briefPath = Join-Path $Out "fix-brief.md"
if (Test-Path -LiteralPath $briefPath) {
  Write-Host "Fix brief:  $briefPath"
}

if ($Post) {
  $reviewPayloadPath = Join-Path $Out "review-payload.json"
  $payloadInfo = Get-Item -LiteralPath $reviewPayloadPath -ErrorAction SilentlyContinue
  if (-not $payloadInfo -or $payloadInfo.Length -eq 0) {
    Die "review-payload.json is missing; cannot post"
  }

  # Same posting path as the GitHub Action: threads, file comments, and the one
  # marked PR comment. opened (not synchronize) so an explicit -Post still
  # publishes a review when every finding already has an open thread.
  Write-Host "Posting the review..."
  $postPlanTs = Join-Path $Root "src\post-plan.ts"
  $githubThreadsTs = Join-Path $Root "src\github-threads.ts"
  $attachRepliesTs = Join-Path $Root "src\attach-replies.ts"

  $dedupedPath = Join-Path $Out "deduped-payload.json"
  $existingReviewPath = Join-Path $Out "existing-review.json"
  $reviewCommentsPath = Join-Path $Out "review-comments.json"
  $filePostedPath = Join-Path $Out "file-posted.json"
  $failuresPath = Join-Path $Out "file-comment-failures.json"
  $postedPath = Join-Path $Out "posted-comments.json"
  $checklistPlanPath = Join-Path $Out "checklist-plan.json"
  $checklistCommentPath = Join-Path $Out "checklist-comment.json"

  Write-Utf8 $postedPath "[]"
  Write-Utf8 $failuresPath "[]"
  Write-Utf8 $filePostedPath "[]"
  Remove-Item -LiteralPath $checklistCommentPath -ErrorAction SilentlyContinue

  if (Test-Path -LiteralPath $reviewCommentsPath) { Remove-Item -LiteralPath $reviewCommentsPath -ErrorAction SilentlyContinue }

  & node --experimental-strip-types $githubThreadsTs --repo $Repo --pr $PR --out $existingReviewPath
  if ($LASTEXITCODE -ne 0) {
    Write-Host "::warning::Could not read existing review threads; posting without dedupe."
    Write-Utf8 $existingReviewPath '{"threads":[],"checklist":null}'
  }

  & node --experimental-strip-types $postPlanTs plan `
    --payload $reviewPayloadPath `
    --existing $existingReviewPath `
    --out-dir $Out `
    --head $HeadSha `
    --repo $Repo `
    --pr $PR `
    --progress-id (Join-Path $Out "progress-comment-id") `
    --pending true
  if ($LASTEXITCODE -ne 0) { Die "post plan failed" }

  $plan = ConvertFrom-Json (Read-TextFile (Join-Path $Out "post-plan.json"))
  $lineCount = [int](Get-JsonProperty $plan "lineCount")
  $fileCount = [int](Get-JsonProperty $plan "fileCount")
  $checklistPlan = ConvertFrom-Json (Read-TextFile $checklistPlanPath)
  $checklistBody = [string](Get-JsonProperty $checklistPlan "body")
  $includeChecklist = [bool](Get-JsonProperty $checklistPlan "includeInBrief")

  $ReviewId = ""
  $Fallback = $false
  $createErr = Join-Path $Out "create-review.err"
  if ($lineCount -ne 0) {
    $createPath = Join-Path $Out "review-create.json"
    $resp = (& gh api --method POST "repos/$Repo/pulls/$PR/reviews" --input $createPath 2>$createErr | Out-String).Trim()
    if ($LASTEXITCODE -eq 0 -and $resp) {
      $ReviewId = [string]((ConvertFrom-Json $resp).id)
      Write-Host "Created pending review $ReviewId with $lineCount line comment(s) and $fileCount file comment(s) to add."
      $paged = Get-GhPagedRows "repos/$Repo/pulls/$PR/reviews/$ReviewId/comments"
      if ($paged.ok) {
        try {
          $mapped = @()
          foreach ($comment in $paged.rows) {
            $mapped += @{
              id = (Get-JsonProperty $comment "id")
              body = [string](Get-JsonProperty $comment "body")
              path = [string](Get-JsonProperty $comment "path")
              line = (Get-JsonProperty $comment "line")
            }
          }
          Write-Utf8 $reviewCommentsPath (ConvertTo-JsonArray $mapped)
        } catch { }
      }
    } else {
      $detail = ""
      if (Test-Path -LiteralPath $createErr) { $detail = ((Read-TextFile $createErr) -replace "\s+", " ").Trim() }
      $sep = ""
      if ($detail) { $sep = ": " }
      Write-Host "::warning::create-review failed$sep$detail. Posting the overview as the single PR comment instead."
      & node --experimental-strip-types $postPlanTs fallback `
        --payload $dedupedPath --checklist $checklistPlanPath --out (Join-Path $Out "comment.md")
      if ($LASTEXITCODE -ne 0) { Die "fallback build failed" }
      $Fallback = $true
    }
  } else {
    Write-Host "No line comments to post; the overview will be published as the single PR comment."
  }

  if (-not $Fallback -and $fileCount -ne 0) {
    $jobs = Read-JsonArray (Join-Path $Out "file-comment-jobs.json")
    $oneRequest = Join-Path $Out "one-request.json"
    $oneFallback = Join-Path $Out "one-fallback.json"
    $postedRows = @()
    $failedRows = @()
    foreach ($job in $jobs) {
      Write-Utf8 $oneRequest (ConvertTo-JsonObject (Get-JsonProperty $job "request"))
      Write-Utf8 $oneFallback (ConvertTo-JsonObject (Get-JsonProperty $job "fallback"))
      $resp = (& gh api --method POST "repos/$Repo/pulls/$PR/comments" --input $oneRequest 2>$null | Out-String).Trim()
      if ($LASTEXITCODE -eq 0 -and $resp) {
        $row = ConvertFrom-Json $resp
        $postedRows += @{
          id = (Get-JsonProperty $row "id")
          body = [string](Get-JsonProperty $row "body")
          path = [string](Get-JsonProperty $row "path")
          line = (Get-JsonProperty $row "line")
        }
      } else {
        Write-Host "::warning::File comment was rejected; it will be added to the checklist."
        $failedRows += (Get-JsonProperty $job "fallback")
      }
    }
    Write-Utf8 $filePostedPath (ConvertTo-JsonArray $postedRows)
    Write-Utf8 $failuresPath (ConvertTo-JsonArray $failedRows)
    if (@($failedRows).Count -ne 0) {
      & node --experimental-strip-types $postPlanTs absorb `
        --out-dir $Out `
        --failures $failuresPath `
        --existing $existingReviewPath `
        --head $HeadSha `
        --progress-id (Join-Path $Out "progress-comment-id") `
        --pending true
      if ($LASTEXITCODE -ne 0) { Die "absorb failed" }
      $checklistPlan = ConvertFrom-Json (Read-TextFile $checklistPlanPath)
      $checklistBody = [string](Get-JsonProperty $checklistPlan "body")
      $includeChecklist = [bool](Get-JsonProperty $checklistPlan "includeInBrief")
    }
  }

  if ($Fallback) {
    # The overview comment also carries the checklist; attach-replies edits this comment.
    & node --experimental-strip-types $postPlanTs overview `
      --body (Join-Path $Out "comment.md") `
      --progress-id (Join-Path $Out "progress-comment-id") `
      --out (Join-Path $Out "overview-comment.json")
    if ($LASTEXITCODE -ne 0) { Die "fallback overview build failed" }
    $row = ConvertFrom-Json (Read-TextFile (Join-Path $Out "overview-comment.json"))
    Write-Utf8 (Join-Path $Out "fallback-body.md") ([string](Get-JsonProperty $row "body"))
    $progressRef = [ref]$ProgressId
    $published = Publish-PrComment -Repo $Repo -PR $PR -OutDir $Out -BodyFile (Join-Path $Out "fallback-body.md") -ProgressId $progressRef
    $ProgressId = $progressRef.Value
    if (-not $published) { Die "could not publish the overview comment" }
    Write-ChecklistFile -OutDir $Out -ProgressId $ProgressId -BodyFile (Join-Path $Out "comment.md")
    Write-Host "Published the overview as the single PR comment $ProgressId."
  } elseif ($includeChecklist -and $checklistBody) {
    if (-not $ProgressId) {
      # The progress comment was never created; publish the single PR comment now so
      # the report-back brief can target it by id (the submit step updates it later).
      & node --experimental-strip-types $postPlanTs overview `
        --payload $dedupedPath --checklist $checklistPlanPath `
        --progress-id (Join-Path $Out "progress-comment-id") `
        --out (Join-Path $Out "overview-comment.json")
      if ($LASTEXITCODE -ne 0) { Die "early overview build failed" }
      $row = ConvertFrom-Json (Read-TextFile (Join-Path $Out "overview-comment.json"))
      Write-Utf8 (Join-Path $Out "overview-early.md") ([string](Get-JsonProperty $row "body"))
      $progressRef = [ref]$ProgressId
      $published = Publish-PrComment -Repo $Repo -PR $PR -OutDir $Out -BodyFile (Join-Path $Out "overview-early.md") -ProgressId $progressRef
      $ProgressId = $progressRef.Value
      if (-not $published) {
        Write-Host "::warning::Could not create the PR comment; the checklist report-back will post its own comment."
      }
    }
    Write-Utf8 (Join-Path $Out "checklist-body.md") $checklistBody
    Write-ChecklistFile -OutDir $Out -ProgressId $ProgressId -BodyFile (Join-Path $Out "checklist-body.md")
  }

  # posted-comments.json: the pending review's comments, the posted file comments,
  # and the reused threads, deduplicated by id.
  $allRows = @(Read-JsonArray $reviewCommentsPath) + @(Read-JsonArray $filePostedPath) +
    @(Read-JsonArray (Join-Path $Out "reused-comments.json"))
  $seen = @{}
  $uniqueRows = @()
  foreach ($row in $allRows) {
    $rowId = Get-JsonProperty $row "id"
    if ($null -eq $rowId -or $seen.ContainsKey([string]$rowId)) { continue }
    $seen[[string]$rowId] = $true
    $uniqueRows += @{
      id = $rowId
      body = [string](Get-JsonProperty $row "body")
      path = [string](Get-JsonProperty $row "path")
      line = (Get-JsonProperty $row "line")
    }
  }
  Write-Utf8 $postedPath (ConvertTo-JsonArray $uniqueRows)

  if ((Test-Path -LiteralPath $briefPath) -and (Test-Path -LiteralPath (Join-Path $Out "fix-brief-targets.json"))) {
    $attachArgs = @("--experimental-strip-types", $attachRepliesTs,
      "--brief", $briefPath, "--targets", (Join-Path $Out "fix-brief-targets.json"),
      "--comments", $postedPath)
    if (Test-Path -LiteralPath $checklistCommentPath) {
      $attachArgs += @("--checklist", $checklistCommentPath)
    }
    & node @attachArgs
    if ($LASTEXITCODE -ne 0) { Die "attach-replies failed" }
  }

  # Secret gists are unlisted but reachable by anyone with the URL; unlike the
  # Action's artifacts they do not inherit the repository's access controls, so
  # private-repo findings leave those controls.
  $BriefUrl = ""
  if (Test-Path -LiteralPath $briefPath) {
    Write-Host "Uploading fix-brief.md as a secret gist..."
    $gistDir = Join-Path ([System.IO.Path]::GetTempPath()) ("fixbrief-ai-gist-" + [System.IO.Path]::GetRandomFileName())
    New-Item -ItemType Directory -Force -Path $gistDir | Out-Null
    $gistCopy = Join-Path $gistDir "fix-brief-pr-$PR.md"
    Write-Utf8 $gistCopy (Read-TextFile $briefPath)
    $gistOut = (& gh gist create --desc "FixBrief AI fix brief for $Repo PR #$PR" $gistCopy 2>$null | Out-String).Trim()
    $gistOk = ($LASTEXITCODE -eq 0)
    Remove-Item -Recurse -Force $gistDir -ErrorAction SilentlyContinue
    if (-not $gistOk) { Die "failed to create gist for fix-brief.md" }
    $BriefUrl = (@($gistOut -split "`r?`n") | Where-Object { $_ -match '^https://gist\.github\.com/' } | Select-Object -Last 1)
    if (-not $BriefUrl) { Die "gh gist create did not print a gist URL (got: $gistOut)" }
    Write-Utf8 (Join-Path $Out "fix-brief-url.txt") "$BriefUrl`n"
    Write-Host "Fix brief gist: $BriefUrl"
  }

  # Publish the single PR comment (cumulative overview + checklist + fix-brief
  # link), then submit the review with its inline threads and a run-scoped body
  # pointing at that comment.
  $PayloadPath = $dedupedPath
  if (-not (Test-Path -LiteralPath $PayloadPath)) { $PayloadPath = $reviewPayloadPath }
  $CommentIdFile = Join-Path $Out "pr-comment-id"
  if (-not (Test-Path -LiteralPath $CommentIdFile)) { $CommentIdFile = Join-Path $Out "progress-comment-id" }
  # previous-body.md was saved by the progress comment step before this run
  # replaced the comment, so resolved findings can be told apart from unlisted ones.

  if (-not (Build-OverviewComment -Root $Root -OutDir $Out -PayloadPath $PayloadPath -Repo $Repo -PR $PR `
      -CommentIdFile $CommentIdFile -ReviewId $ReviewId -BriefUrl $BriefUrl -WithInline:$false)) {
    Die "could not build the review comment"
  }
  if (-not (Publish-OverviewComment -Repo $Repo -PR $PR -OutDir $Out)) {
    if ($ReviewId) {
      Die "could not publish the review comment; pending review $ReviewId was kept (submit it on $Url)"
    }
    Die "could not publish the review comment"
  }

  if ($ReviewId) {
    $commentId = ""
    $prCommentIdFile = Join-Path $Out "pr-comment-id"
    if (Test-Path -LiteralPath $prCommentIdFile) { $commentId = (Read-TextFile $prCommentIdFile).Trim() }
    $submitPath = Join-Path $Out "review-submit.json"
    $submitArgs = @("--experimental-strip-types", $postPlanTs, "review-body",
      "--payload", $PayloadPath, "--brief-url", $BriefUrl, "--out", $submitPath)
    if ($commentId) {
      $submitArgs += @("--comment-url", "https://github.com/$Repo/pull/$PR#issuecomment-$commentId")
    }
    & node @submitArgs
    if ($LASTEXITCODE -ne 0) { Die "could not build the review body" }
    $submitErr = Join-Path $Out "submit.err"
    & gh api --method POST "repos/$Repo/pulls/$PR/reviews/$ReviewId/events" --input $submitPath 2>$submitErr | Out-Null
    if ($LASTEXITCODE -eq 0) {
      Write-Host "Submitted review $ReviewId with its inline threads."
    } else {
      Write-Host "warning: could not submit the pending review; moving its inline findings into the review comment"
      $rebuilt = Build-OverviewComment -Root $Root -OutDir $Out -PayloadPath $PayloadPath -Repo $Repo -PR $PR `
        -CommentIdFile $CommentIdFile -ReviewId $ReviewId -BriefUrl $BriefUrl -WithInline:$true
      if ($rebuilt -and (Publish-OverviewComment -Repo $Repo -PR $PR -OutDir $Out)) {
        & gh api --method DELETE "repos/$Repo/pulls/$PR/reviews/$ReviewId" 2>$null | Out-Null
      } else {
        Write-Host "warning: keeping pending review $ReviewId (its findings are only visible to you)"
      }
    }
  }
  Write-Host "Posted the review to $Url"
} else {
  if ((Test-Path -LiteralPath $briefPath) -and (Test-Path -LiteralPath (Join-Path $Out "fix-brief-targets.json"))) {
    Write-Utf8 (Join-Path $Out "posted-comments.json") "[]"
    & node --experimental-strip-types (Join-Path $Root "src\attach-replies.ts") `
      --brief $briefPath --targets (Join-Path $Out "fix-brief-targets.json") `
      --comments (Join-Path $Out "posted-comments.json")
    if ($LASTEXITCODE -ne 0) { Die "attach-replies failed" }
  }
  Write-Host "Not posted (re-run with -Post to publish the review)."
}
