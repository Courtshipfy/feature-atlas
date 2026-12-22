param([string]$RiderHome, [switch]$Test, [string]$PreviewPath)
$ErrorActionPreference = 'Stop'
if (!$RiderHome) {
    $process = Get-Process -Name rider64 -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$process) { throw 'Rider is not running. Pass -RiderHome <path>.' }
    $RiderHome = Split-Path (Split-Path $process.Path)
}
$product = Get-Content -Raw -Encoding UTF8 (Join-Path $RiderHome 'product-info.json') | ConvertFrom-Json
if ($product.productCode -ne 'RD' -or $product.buildNumber -notlike '263.*') { throw "Requires Rider 263.*" }
# Compile into a fresh per-run directory so concurrent or failed builds never wipe earlier output.
$run = Join-Path (Join-Path $PSScriptRoot 'build') ([guid]::NewGuid().ToString('N'))
$plugin = Join-Path $run 'FeatureAtlas'
$classes = Join-Path $run 'classes'
$engine = Join-Path $plugin 'engine'
$lib = Join-Path $plugin 'lib'
$null = New-Item -ItemType Directory -Path (Join-Path $classes 'META-INF'),$engine,$lib -Force
$javac = Join-Path $RiderHome 'jbr/bin/javac.exe'
$cp = Join-Path $RiderHome 'lib/*'
$sources = (Get-ChildItem (Join-Path $PSScriptRoot 'src') -Filter '*.java').FullName
& $javac -proc:none -encoding UTF-8 -classpath $cp -d $classes $sources
if ($LASTEXITCODE) { throw 'Plugin compilation failed' }
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'META-INF/plugin.xml') -Destination (Join-Path $classes 'META-INF')
# Engine ships only the agreed files: worker.mjs and index.mjs; module JSON lives in the user project.
foreach($name in 'index.mjs','worker.mjs'){
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $engine
}
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
function New-PluginArchive([string]$Folder,[string]$Archive,[string]$Prefix='') {
    $base = (Resolve-Path -LiteralPath $Folder).Path
    $zipFile = [IO.Compression.ZipFile]::Open($Archive,[IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach($item in Get-ChildItem -LiteralPath $base -Recurse -File) {
            $name = $Prefix + $item.FullName.Substring($base.Length + 1).Replace('\','/')
            $null = [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zipFile,$item.FullName,$name)
        }
    } finally { $zipFile.Dispose() }
}
New-PluginArchive $classes (Join-Path $lib 'FeatureAtlas.jar')
$dist = Join-Path $PSScriptRoot 'dist'
$null = New-Item -ItemType Directory -Path $dist -Force
$zip = Join-Path $dist 'FeatureAtlas.zip'
$zipStaging = Join-Path $run 'FeatureAtlas.zip'
New-PluginArchive $plugin $zipStaging 'FeatureAtlas/'
Move-Item -LiteralPath $zipStaging -Destination $zip -Force
if ($Test) {
    $testClasses = Join-Path $run 'test-classes'
    $null = New-Item -ItemType Directory -Path $testClasses -Force
    $pluginJar = Join-Path $lib 'FeatureAtlas.jar'
    $testCp = "$pluginJar;$cp"
    & $javac -proc:none -encoding UTF-8 -classpath $testCp -d $testClasses (Join-Path $PSScriptRoot 'tests/Smoke.java')
    if ($LASTEXITCODE) { throw 'Smoke compilation failed' }
    $workerPath = (Resolve-Path -LiteralPath (Join-Path $engine 'worker.mjs')).Path
    $examplePath = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'examples/checkout')).Path
    $java = Join-Path $RiderHome 'jbr/bin/java.exe'
    $runCp = "$testClasses;$pluginJar;$cp"
    $javaArgs = @('-Djava.awt.headless=true', '-cp', $runCp, 'featureatlas.Smoke', $workerPath, $examplePath)
    if ($PreviewPath) {
        $preview = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($PreviewPath)
        $previewDir = Split-Path -Parent $preview
        if ($previewDir) { $null = New-Item -ItemType Directory -Path $previewDir -Force }
        $javaArgs += $preview
    }
    & $java @javaArgs
    if ($LASTEXITCODE) { throw 'Smoke test failed' }
}
Write-Output $zip
