param(
    [string]$ApiOrigin,
    [string]$CreateOnly,
    [string]$ReadLink,
    [string]$Passphrase = ''
)

$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/../src/lib/1time.ps1"

if ($CreateOnly) { New-OneTimeLink -Secret $CreateOnly -Passphrase $Passphrase -HostUrl $ApiOrigin; return }
if ($ReadLink) { (Read-OneTimeLink $ReadLink -Passphrase $Passphrase).Text; return }

$failed = 0

function Test-Check([string]$Name, [scriptblock]$Body) {
    try {
        & $Body
        Write-Host "PASS $Name"
    } catch {
        $script:failed++
        Write-Host "FAIL $Name -- $($_.Exception.Message)"
    }
}

function Assert-Equal($Actual, $Expected) {
    if ($Actual -cne $Expected) { throw "expected '$Expected', got '$Actual'" }
}

function Assert-Throws([scriptblock]$Body, [string]$Pattern) {
    try { & $Body } catch {
        if ($_.Exception.Message -notmatch $Pattern) { throw "wrong error: $($_.Exception.Message)" }
        return
    }
    throw 'expected an error, none was thrown'
}

$key = 'K7bQ2mXp9vRt4nLw8zYc'
$goodFragment = "$key" + 'AbCdEfGhIjKlMnOpQrStUv'

Write-Host "PowerShell $($PSVersionTable.PSVersion) on .NET $([Environment]::Version)"

Test-Check 'V1 keys without passphrase' {
    $keys = Get-OneTimeKeys '' $key
    Assert-Equal $keys.ReadToken '5e6c13f429c1e6eb0c69bc2e67e98e7aa18db0a4bac73f943858694ac3fbe957'
    Assert-Equal $keys.ReadTokenHash '3bfecb0a1d1bc37a3e70eb843af6578ee1fa34c19fd059a89dfbdda4523bf396'
}

Test-Check 'V2 keys with passphrase' {
    $keys = Get-OneTimeKeys 'correct horse' $key
    Assert-Equal $keys.ReadToken '236c0385cdff9e6707c0ab1d20f936c0e6ab75dc5ce09170ca528cd39cc3a10f'
    Assert-Equal $keys.ReadTokenHash '323a850509f83d441ac10a8383cccbe356044213dd6439e9c7375eb788f35acc'
}

Test-Check 'V3 decrypts the published message' {
    $keys = Get-OneTimeKeys '' $key
    Assert-Equal (ConvertFrom-OneTimeCiphertext '9uCJlv0mLOve6cWh.-Z5xKVVauhg2NAM1n-AjlKZsT4m5sWjAYgKGql9AIl0' $keys.AesKey) 'hello from 1time'
}

Test-Check 'V5 link parsing' {
    $parts = ConvertFrom-OneTimeLink "https://1time.io/v/#$goodFragment"
    Assert-Equal $parts.Origin 'https://1time.io'
    Assert-Equal $parts.RandomKey $key
    Assert-Equal $parts.Id 'AbCdEfGhIjKlMnOpQrStUv'
}

$shortToken = 'AbCdEfGhIjKlMnOpQrStUvBa'

Test-Check 'short vector: id and read token without and with a passphrase' {
    Assert-Equal (Get-OneTimeShortId $shortToken) 'Ba2PbF8oDTGswHDoAF9jkS-g'
    Assert-Equal (Get-OneTimeKeys '' $shortToken 'onetimelink:v4').ReadToken '93cd872a75f87f25e162e516b450e698381eb831ed5027f93069315c9baa2482'
    Assert-Equal (Get-OneTimeKeys '' ($shortToken + 'correct horse') 'onetimelink:v4').ReadToken 'd417b1252ce098160c2cb90034ee253172d9aae982dae4bd1664debb01928209'
}

Test-Check 'short vector: read token hash without and with a passphrase' {
    Assert-Equal (Get-OneTimeKeys '' $shortToken 'onetimelink:v4').ReadTokenHash 'b8c478e99ddd29ced34cdc4f0d9fc22a570d7b7f175a0551dbbccb217e0fa514'
    Assert-Equal (Get-OneTimeKeys '' ($shortToken + 'correct horse') 'onetimelink:v4').ReadTokenHash '4b7afc4fe8c3a13f8818291852b6a56598384e153afccd19154d037023006356'
}

Test-Check 'short link parsing' {
    $parts = ConvertFrom-OneTimeLink "https://1time.io/v/#$shortToken"
    Assert-Equal $parts.Token $shortToken
    foreach ($bad in $shortToken.Substring(0, 23), ($shortToken + 'A'), ($shortToken.Substring(0, 23) + '_'), ($shortToken.Substring(0, 23) + '-')) {
        Assert-Throws { ConvertFrom-OneTimeLink "https://1time.io/v/#$bad" } 'Not a 1time'
    }
}

Test-Check 'short window: 33 days ahead and one day behind pass; 34 ahead and 2 behind do not' {
    $alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    $today = [long][Math]::Floor([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() / 86400000)
    $tokenFor = { param($days) $day = ($today + $days) % 3968; ('k' * 22) + $alphabet[[Math]::Floor($day / 62)] + $alphabet[$day % 62] }
    foreach ($days in 0, 33, -1) { if (-not (Test-OneTimeShortLinkInWindow (& $tokenFor $days))) { throw "$days days should be inside" } }
    foreach ($days in 34, -2) { if (Test-OneTimeShortLinkInWindow (& $tokenFor $days)) { throw "$days days should be outside" } }
}

Test-Check 'encrypt then decrypt, including non-ASCII' {
    $aesKey = (Get-OneTimeKeys 'pass' $key).AesKey
    foreach ($text in 'plain', "line1`nline2", 'Привет, мир 你好 🔐') {
        Assert-Equal (ConvertFrom-OneTimeCiphertext (ConvertTo-OneTimeCiphertext $text $aesKey) $aesKey) $text
    }
}

Test-Check 'two encryptions use different IVs' {
    $aesKey = (Get-OneTimeKeys '' $key).AesKey
    $first = (ConvertTo-OneTimeCiphertext 'same' $aesKey).Split('.')[0]
    $second = (ConvertTo-OneTimeCiphertext 'same' $aesKey).Split('.')[0]
    if ($first -ceq $second) { throw 'IV repeated' }
}

Test-Check 'new token is 24 alphabet characters with the protocol marker and differs between draws' {
    $alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    foreach ($seconds in 1, 3600, 86400, 2592000) {
        $token = New-OneTimeToken $seconds
        if ($token -cnotmatch '^[A-Za-z0-9_-]{23}[A-Za-z0-9]\z') { throw 'bad token shape' }
        $day = [long][Math]::Ceiling(([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + $seconds * 1000) / 86400000) % 3968
        $marker = $alphabet[[Math]::Floor($day / 62)] + $alphabet[$day % 62]
        if ($token.Substring(22) -cne $marker -and $token.Substring(22) -cne ($alphabet[[Math]::Floor(($day + 1) % 3968 / 62)] + $alphabet[($day + 1) % 62])) { throw "wrong marker for $seconds seconds" }
        if ($token -ceq (New-OneTimeToken $seconds)) { throw 'token repeated' }
    }
}

Test-Check 'link: wrong length rejected' {
    Assert-Throws { ConvertFrom-OneTimeLink "https://1time.io/v/#$($goodFragment.Substring(1))" } 'not a 1time'
}

Test-Check 'link: character outside the alphabet rejected' {
    Assert-Throws { ConvertFrom-OneTimeLink "https://1time.io/v/#$($goodFragment.Substring(0, 41))!" } 'not a 1time'
}

Test-Check 'link: /f/ path rejected' {
    Assert-Throws { ConvertFrom-OneTimeLink "https://1time.io/f/#$goodFragment" } 'not a 1time'
}

Test-Check 'link: uppercase /V/ path rejected' {
    Assert-Throws { ConvertFrom-OneTimeLink "https://1time.io/V/#$goodFragment" } 'not a 1time'
}

Test-Check 'link: http on a non-loopback host rejected' {
    Assert-Throws { ConvertFrom-OneTimeLink "http://example.com/v/#$goodFragment" } 'loopback'
}

Test-Check 'link: http on loopback accepted' {
    Assert-Equal (ConvertFrom-OneTimeLink "http://127.0.0.1:8080/v/#$goodFragment").Origin 'http://127.0.0.1:8080'
}

Test-Check 'host: http on a non-loopback host rejected' {
    Assert-Throws { New-OneTimeLink -Secret 'x' -HostUrl 'http://example.com' } 'loopback'
}

function Invoke-RestMethod {
    param($Method, $Uri, $Body, $ContentType, $UserAgent, $TimeoutSec, [switch]$SkipHttpErrorCheck, $StatusCodeVariable)
    $script:calls.Add(@{ Uri = $Uri; Body = $Body })
    $reply = & $script:replies.Dequeue() ($Body | ConvertFrom-Json)
    Set-Variable -Name $StatusCodeVariable -Value $reply.Code -Scope 1
    [pscustomobject]$reply.Body
}

function Set-Replies([scriptblock[]]$Replies) {
    $script:calls = [Collections.Generic.List[object]]::new()
    $script:replies = [Collections.Generic.Queue[scriptblock]]::new($Replies)
}

Test-Check 'save request shape: 24-character fragment, derived id, v 4, no retry' {
    Set-Replies { param($body) @{ Code = 200; Body = @{ status = 'ok'; newId = $body.id } } }
    $link = New-OneTimeLink -Secret 'hello' -ExpiresInSeconds 3600 -Views 2
    $token = $link.Substring('https://1time.io/v/#'.Length)
    if ($link -cnotmatch '^https://1time\.io/v/#[A-Za-z0-9_-]{23}[A-Za-z0-9]\z') { throw "bad link $link" }
    Assert-Equal $script:calls.Count 1
    Assert-Equal $script:calls[0].Uri 'https://1time.io/api/saveSecret?src=pwsh'
    $body = $script:calls[0].Body | ConvertFrom-Json
    Assert-Equal (($body.PSObject.Properties.Name | Sort-Object) -join ',') 'duration,id,readTokenHash,secretMessage,v,views'
    Assert-Equal $body.v 4
    Assert-Equal $body.duration 3600
    Assert-Equal $body.views 2
    Assert-Equal $body.id (Get-OneTimeShortId $token)
    Assert-Equal $body.readTokenHash (Get-OneTimeKeys '' $token 'onetimelink:v4').ReadTokenHash
    if ($script:calls[0].Body.Contains($token.Substring(0, 22))) { throw 'token left the client' }
}

Test-Check 'save answers: clock, exists, error, a wrong id and 503 retry fail after one request' {
    $cases = @(
        @{ Reply = @{ Code = 200; Body = @{ status = 'clock'; newId = '0' } }; Pattern = 'device clock seems off' },
        @{ Reply = @{ Code = 200; Body = @{ status = 'exists'; newId = '0' } }; Pattern = 'Could not create the link' },
        @{ Reply = @{ Code = 200; Body = @{ status = 'error'; newId = '0' } }; Pattern = 'too large, or the server, if self-hosted' },
        @{ Reply = @{ Code = 200; Body = @{ status = 'ok'; newId = ('x' * 24) } }; Pattern = 'did not accept' },
        @{ Reply = @{ Code = 503; Body = @{ status = 'retry'; newId = '0' } }; Pattern = 'HTTP 503' }
    )
    foreach ($case in $cases) {
        $reply = $case.Reply
        $scripted = { $reply }.GetNewClosure()
        Set-Replies $scripted
        Assert-Throws { New-OneTimeLink -Secret 'hello' } $case.Pattern
        Assert-Equal $script:calls.Count 1
    }
}

Test-Check 'read: 503 retry is repeated, then no message' {
    Set-Replies { @{ Code = 503; Body = @{ status = 'retry' } } }, { @{ Code = 200; Body = @{ status = 'no message' } } }
    Assert-Throws { Read-OneTimeLink "https://1time.io/v/#$goodFragment" } 'No message'
    Assert-Equal $script:calls.Count 2
}

Remove-Item Function:Invoke-RestMethod

if ($ApiOrigin) {
    Test-Check 'live: create then read, second read fails' {
        $text = 'secret ключ 🔐'
        $link = New-OneTimeLink -Secret $text -HostUrl $ApiOrigin
        Assert-Equal (Read-OneTimeLink $link).Text $text
        Assert-Throws { Read-OneTimeLink $link } 'no message'
    }

    Test-Check 'live: two views report one left' {
        $link = 'two views' | New-OneTimeLink -Views 2 -HostUrl $ApiOrigin
        Assert-Equal (Read-OneTimeLink $link).ViewsLeft 1
    }

    Test-Check 'live: wrong passphrase fails, correct one still works' {
        $link = New-OneTimeLink -Secret 'guarded' -Passphrase 'correct horse' -HostUrl $ApiOrigin
        Assert-Throws { Read-OneTimeLink $link } 'wrong key'
        Assert-Throws { Read-OneTimeLink $link -Passphrase 'nope' } 'wrong key'
        Assert-Equal (Read-OneTimeLink $link -Passphrase 'correct horse').Text 'guarded'
    }

    Test-Check 'live: created link has a 24-character fragment and keeps the passphrase out of the id' {
        $plain = New-OneTimeLink -Secret 'a' -HostUrl $ApiOrigin
        $guarded = New-OneTimeLink -Secret 'b' -Passphrase 'correct horse' -HostUrl $ApiOrigin
        foreach ($link in $plain, $guarded) { Assert-Equal ($link -split '#')[1].Length 24 }
        Assert-Equal (Read-OneTimeLink $plain).Text 'a'
        Assert-Equal (Read-OneTimeLink $guarded -Passphrase 'correct horse').Text 'b'
    }

    Test-Check 'live: invalid views rejected client-side' {
        Assert-Throws { New-OneTimeLink -Secret 'x' -Views 11 -HostUrl $ApiOrigin } 'Views'
    }

    Test-Check 'live: invalid expiry rejected client-side' {
        Assert-Throws { New-OneTimeLink -Secret 'x' -ExpiresInSeconds 0 -HostUrl $ApiOrigin } 'ExpiresInSeconds'
    }
}

if ($failed) { Write-Host "$failed check(s) failed"; exit 1 }
Write-Host 'All checks passed'
