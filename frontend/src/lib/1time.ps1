#Requires -Version 7.2
# Put your own contact URL here (homepage, repository or mailto:); it is sent in the User-Agent.
$OneTimeContactUrl = ''

function ConvertTo-OneTimeBase64Url([byte[]]$Bytes) {
    [Convert]::ToBase64String($Bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

function ConvertFrom-OneTimeBase64Url([string]$Text) {
    $standard = $Text.Replace('-', '+').Replace('_', '/')
    [Convert]::FromBase64String($standard.PadRight($standard.Length + (4 - $standard.Length % 4) % 4, '='))
}

function New-OneTimeToken([int]$ExpiresInSeconds) {
    $alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    $random = [Security.Cryptography.RandomNumberGenerator]
    $day = [long][Math]::Ceiling(([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + $ExpiresInSeconds * 1000) / 86400000) % 3968
    (-join (1..22 | ForEach-Object { $alphabet[$random::GetInt32($alphabet.Length)] })) + $alphabet[[Math]::Floor($day / 62)] + $alphabet[$day % 62]
}

function Get-OneTimeKeys([string]$Passphrase, [string]$RandomKey, [string]$Salt = 'onetimelink:v2') {
    $utf8 = [Text.Encoding]::UTF8
    $material = $utf8.GetBytes($Passphrase + $RandomKey)
    $saltBytes = $utf8.GetBytes($Salt)
    $sha256 = [Security.Cryptography.HashAlgorithmName]::SHA256
    $authBytes = [Security.Cryptography.HKDF]::DeriveKey($sha256, $material, 32, $saltBytes, $utf8.GetBytes('auth'))
    $readToken = [Convert]::ToHexString($authBytes).ToLowerInvariant()
    $aesKey = [Security.Cryptography.HKDF]::DeriveKey($sha256, $material, 32, $saltBytes, $utf8.GetBytes('encrypt'))
    $hashBytes = [Security.Cryptography.SHA256]::HashData($utf8.GetBytes($readToken))
    [pscustomobject]@{
        AesKey        = $aesKey
        ReadToken     = $readToken
        ReadTokenHash = [Convert]::ToHexString($hashBytes).ToLowerInvariant()
    }
}

function Get-OneTimeShortId([string]$Token) {
    $utf8 = [Text.Encoding]::UTF8
    $sha256 = [Security.Cryptography.HashAlgorithmName]::SHA256
    $idBytes = [Security.Cryptography.HKDF]::DeriveKey($sha256, $utf8.GetBytes($Token), 16, $utf8.GetBytes('onetimelink:v4'), $utf8.GetBytes('id'))
    $Token.Substring(22) + (ConvertTo-OneTimeBase64Url $idBytes)
}

function Test-OneTimeShortLinkInWindow([string]$Token) {
    $alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    $day = $alphabet.IndexOf($Token[22]) * 62 + $alphabet.IndexOf($Token[23])
    $today = [long][Math]::Floor([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() / 86400000)
    $distance = (($day - $today) % 3968 + 3968) % 3968
    $distance -le 33 -or $distance -eq 3967
}

function ConvertTo-OneTimeCiphertext([string]$Text, [byte[]]$AesKey) {
    $plain = [Text.Encoding]::UTF8.GetBytes($Text)
    $iv = [Security.Cryptography.RandomNumberGenerator]::GetBytes(12)
    $cipher = [byte[]]::new($plain.Length)
    $tag = [byte[]]::new(16)
    $aes = [Security.Cryptography.AesGcm]::new($AesKey)
    try { $aes.Encrypt($iv, $plain, $cipher, $tag) } finally { $aes.Dispose() }
    (ConvertTo-OneTimeBase64Url $iv) + '.' + (ConvertTo-OneTimeBase64Url ([byte[]]($cipher + $tag)))
}

function ConvertFrom-OneTimeCiphertext([string]$Wire, [byte[]]$AesKey) {
    $ivText, $bodyText = $Wire.Split('.')
    $iv = ConvertFrom-OneTimeBase64Url $ivText
    $body = ConvertFrom-OneTimeBase64Url $bodyText
    $cipher = [byte[]]::new($body.Length - 16)
    $tag = [byte[]]::new(16)
    [Array]::Copy($body, $cipher, $cipher.Length)
    [Array]::Copy($body, $cipher.Length, $tag, 0, 16)
    $plain = [byte[]]::new($cipher.Length)
    $aes = [Security.Cryptography.AesGcm]::new($AesKey)
    try { $aes.Decrypt($iv, $cipher, $tag, $plain) } finally { $aes.Dispose() }
    [Text.Encoding]::UTF8.GetString($plain)
}

function Get-OneTimeOrigin([string]$Url) {
    $uri = $null
    if (-not [Uri]::TryCreate($Url, 'Absolute', [ref]$uri) -or $uri.Scheme -notin 'http', 'https') {
        throw 'Expected an http(s) URL.'
    }
    if ($uri.Scheme -eq 'http' -and $uri.Host -notin '127.0.0.1', 'localhost', '[::1]') {
        throw 'Plain http is only allowed for loopback hosts; use https.'
    }
    $uri.GetLeftPart('Authority')
}

function ConvertFrom-OneTimeLink([string]$Link) {
    $origin = Get-OneTimeOrigin $Link
    $uri = [Uri]$Link
    $fragment = $uri.Fragment.TrimStart('#')
    if ($uri.AbsolutePath -ceq '/v/' -and $fragment -cmatch '^[A-Za-z0-9_-]{23}[A-Za-z0-9]\z') {
        return [pscustomobject]@{ Origin = $origin; Token = $fragment }
    }
    if ($uri.AbsolutePath -cne '/v/' -or $fragment -cnotmatch '^[A-Za-z0-9_-]{42}\z') {
        throw 'Not a 1time text link: expected /v/# followed by 42 or 24 characters.'
    }
    [pscustomobject]@{ Origin = $origin; RandomKey = $fragment.Substring(0, 20); Id = $fragment.Substring(20) }
}

function Invoke-OneTimeApi([string]$Origin, [string]$Endpoint, [hashtable]$Body, [int]$Retries = 3) {
    $userAgent = if ($OneTimeContactUrl) { "1time-pwsh/1.0 (+$OneTimeContactUrl)" } else { '1time-pwsh/1.0' }
    $request = @{
        Method             = 'Post'
        Uri                = "$Origin/api/${Endpoint}?src=pwsh"
        Body               = $Body | ConvertTo-Json -Compress
        ContentType        = 'application/json'
        UserAgent          = $userAgent
        TimeoutSec         = 60
        SkipHttpErrorCheck = $true
        StatusCodeVariable = 'statusCode'
    }
    for ($attempt = 1; ; $attempt++) {
        $response = Invoke-RestMethod @request
        if ($statusCode -eq 503 -and $response.status -eq 'retry' -and $attempt -le $Retries) {
            Start-Sleep -Milliseconds (250 * $attempt)
            continue
        }
        if ($statusCode -ne 200) { throw "1time API answered HTTP $statusCode." }
        return $response
    }
}

function New-OneTimeLink {
    param(
        [Parameter(Mandatory, ValueFromPipeline)][string]$Secret,
        [ValidateRange(1, 2592000)][int]$ExpiresInSeconds = 86400,
        [ValidateRange(1, 10)][int]$Views = 1,
        [string]$Passphrase = '',
        [string]$HostUrl = 'https://1time.io'
    )
    process {
        $origin = Get-OneTimeOrigin $HostUrl
        $token = New-OneTimeToken $ExpiresInSeconds
        $keys = Get-OneTimeKeys '' ($token + $Passphrase) 'onetimelink:v4'
        $id = Get-OneTimeShortId $token
        $response = Invoke-OneTimeApi $origin 'saveSecret' @{
            secretMessage = ConvertTo-OneTimeCiphertext $Secret $keys.AesKey
            readTokenHash = $keys.ReadTokenHash
            id            = $id
            v             = 4
            duration      = $ExpiresInSeconds
            views         = $Views
        } 0
        switch ($response.status) {
            'clock' { throw 'Your device clock seems off. Fix it and try again.' }
            'exists' { throw 'Could not create the link. Try again.' }
            'error' { throw 'The server refused the save. It may be too large, or the server, if self-hosted, does not support short links yet.' }
        }
        if ($response.status -ne 'ok' -or $response.newId -cne $id) { throw 'The server did not accept the secret.' }
        "$origin/v/#$token"
    }
}

function Read-OneTimeLink {
    param(
        [Parameter(Mandatory)][string]$Link,
        [string]$Passphrase = ''
    )
    $parts = ConvertFrom-OneTimeLink $Link
    $short = [bool]$parts.Token
    if ($short -and -not (Test-OneTimeShortLinkInWindow $parts.Token)) { throw 'No message: already read, expired or never existed.' }
    $keys = if ($short) { Get-OneTimeKeys '' ($parts.Token + $Passphrase) 'onetimelink:v4' } else { Get-OneTimeKeys $Passphrase $parts.RandomKey }
    $id = if ($short) { Get-OneTimeShortId $parts.Token } else { $parts.Id }
    $response = Invoke-OneTimeApi $parts.Origin 'get' @{ id = $id; hashedKey = $keys.ReadToken }
    switch ($response.status) {
        'ok' {
            [pscustomobject]@{
                Text      = ConvertFrom-OneTimeCiphertext $response.cryptedMessage $keys.AesKey
                ViewsLeft = [int]$response.viewsLeft
                ExpiresIn = [int]$response.expiresIn
            }
        }
        'wrong key' { throw 'Wrong key: the passphrase is missing or incorrect.' }
        'no message' { throw 'No message: already read, expired or never existed.' }
        default { throw 'The server could not process the request.' }
    }
}
