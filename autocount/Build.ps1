$ErrorActionPreference = 'Stop'
$sdk = Join-Path $env:ProgramFiles 'AutoCount\Accounting 2.2'
$framework = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Reference Assemblies\Microsoft\Framework\.NETFramework\v4.8'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$output = Join-Path $PSScriptRoot 'bin'
[void](New-Item -ItemType Directory -Path $output -Force)
$exe = Join-Path $output 'WhatsAppAutoCount.exe'
$refs = @('mscorlib', 'System', 'System.Core', 'System.Data', 'System.Data.DataSetExtensions',
          'System.Drawing', 'System.Windows.Forms', 'System.Xml', 'System.Web.Extensions') |
    ForEach-Object { '/r:' + (Join-Path $framework "$_.dll") }
foreach ($name in 'AutoCount','AutoCount.UI','AutoCount.Accounting','AutoCount.Accounting.UI',
                  'AutoCount.Invoicing','AutoCount.Sales','AutoCount.Stock') {
    $refs += '/r:' + (Join-Path $sdk "$name.dll")
}
Get-ChildItem -LiteralPath $sdk -Filter 'DevExpress*.dll' | ForEach-Object { $refs += '/r:' + $_.FullName }
& $csc /nologo /noconfig /nostdlib+ /platform:x64 /target:exe ("/out:" + $exe) @refs (Join-Path $PSScriptRoot 'Bridge.cs')
if ($LASTEXITCODE -ne 0) { throw 'Bridge compilation failed.' }
# Carry only the vendor startup and assembly binding configuration.
$vendor = [xml](Get-Content -LiteralPath (Join-Path $sdk 'Accounting.exe.config') -Raw)
$config = [xml]'<configuration />'
foreach ($name in 'startup','runtime') {
    $section = $vendor.configuration.SelectSingleNode($name)
    if ($section) { [void]$config.DocumentElement.AppendChild($config.ImportNode($section, $true)) }
}
$config.Save($exe + '.config')
& $exe --self-test
if ($LASTEXITCODE -ne 0) { throw 'Offline bridge self-test failed.' }
