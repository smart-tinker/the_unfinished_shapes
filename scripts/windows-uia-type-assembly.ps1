function Initialize-UiaTypeAssemblyDirectory {
  param(
    [Parameter(Mandatory=$true)][string]$Directory,
    [Parameter(Mandatory=$true)][string]$TempRoot,
    [Parameter(Mandatory=$true)][ValidateSet('initialize','reuse')][string]$Mode
  )
  if ([string]::IsNullOrWhiteSpace($Directory) -or
      [string]::IsNullOrWhiteSpace($TempRoot) -or
      -not [IO.Path]::IsPathRooted($Directory) -or
      -not [IO.Path]::IsPathRooted($TempRoot)) {
    throw 'uia-type-directory-path'
  }
  $fullPath = [IO.Path]::GetFullPath($Directory)
  $tempRoot = [IO.Path]::GetFullPath($TempRoot).TrimEnd([char[]]@(
    [IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar
  ))
  $parent = [IO.Path]::GetDirectoryName($fullPath)
  if (-not [string]::Equals($parent, $tempRoot, [StringComparison]::OrdinalIgnoreCase) -or
      [IO.Path]::GetFileName($fullPath) -cnotmatch '^tus-uia-[0-9a-f]{32}$') {
    throw 'uia-type-directory-location'
  }
  $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  if ($Mode -eq 'initialize') {
    if ([IO.Directory]::Exists($fullPath) -or [IO.File]::Exists($fullPath)) {
      throw 'uia-type-directory-exists'
    }
    $inheritance = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor
      [Security.AccessControl.InheritanceFlags]::ObjectInherit
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner($currentSid)
    $rule = [Security.AccessControl.FileSystemAccessRule]::new(
      $currentSid,
      [Security.AccessControl.FileSystemRights]::FullControl,
      $inheritance,
      [Security.AccessControl.PropagationFlags]::None,
      [Security.AccessControl.AccessControlType]::Allow
    )
    [void]$acl.AddAccessRule($rule)
    [void][IO.Directory]::CreateDirectory($fullPath, $acl)
  }
  if (-not [IO.Directory]::Exists($fullPath)) {
    throw 'uia-type-directory-missing'
  }
  $item = Get-Item -LiteralPath $fullPath -Force
  if (-not $item.PSIsContainer -or
      ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw 'uia-type-directory-reparse'
  }
  $acl = [IO.Directory]::GetAccessControl($fullPath)
  $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  $inheritance = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor
    [Security.AccessControl.InheritanceFlags]::ObjectInherit
  if (-not $acl.AreAccessRulesProtected -or
      $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $currentSid.Value -or
      $rules.Count -ne 1 -or
      $rules[0].IdentityReference.Value -ne $currentSid.Value -or
      $rules[0].AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or
      $rules[0].FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or
      $rules[0].InheritanceFlags -ne $inheritance -or
      $rules[0].PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None -or
      $rules[0].IsInherited) {
    throw 'uia-type-directory-acl'
  }
  if ($Mode -eq 'initialize' -and @(Get-ChildItem -LiteralPath $fullPath -Force).Count -ne 0) {
    throw 'uia-type-directory-not-empty'
  }
  return $fullPath
}

function Add-UiaTypeDefinition {
  param(
    [Parameter(Mandatory=$true)][string]$Directory,
    [Parameter(Mandatory=$true)][ValidateSet('initialize','reuse')][string]$Mode,
    [Parameter(Mandatory=$true)][ValidatePattern('^Tus[A-Za-z0-9]{1,64}$')][string]$TypeName,
    [Parameter(Mandatory=$true)][string]$TypeDefinition
  )
  $reader = $TypeName -ceq 'TusUiaReader'
  $extension = if ($reader) { '.exe' } else { '.dll' }
  $assemblyPath = Join-Path $Directory ($TypeName + $extension)
  $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  if ($Mode -eq 'initialize') {
    if ([IO.File]::Exists($assemblyPath) -or [IO.Directory]::Exists($assemblyPath)) {
      throw 'uia-type-assembly-exists'
    }
    if ($reader) {
      Add-Type -TypeDefinition $TypeDefinition -ReferencedAssemblies (Get-UiaReaderReferences) -OutputAssembly $assemblyPath -OutputType ConsoleApplication
    } else {
      $null = Add-Type -TypeDefinition $TypeDefinition -OutputAssembly $assemblyPath -OutputType Library -PassThru
    }
    $fileItem = Get-Item -LiteralPath $assemblyPath -Force
    if ($fileItem.PSIsContainer -or
        ($fileItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw 'uia-type-assembly-reparse'
    }
    $fileAcl = New-Object System.Security.AccessControl.FileSecurity
    $fileAcl.SetAccessRuleProtection($true, $false)
    $fileAcl.SetOwner($currentSid)
    $fileRule = [Security.AccessControl.FileSystemAccessRule]::new(
      $currentSid,
      [Security.AccessControl.FileSystemRights]::FullControl,
      [Security.AccessControl.InheritanceFlags]::None,
      [Security.AccessControl.PropagationFlags]::None,
      [Security.AccessControl.AccessControlType]::Allow
    )
    [void]$fileAcl.AddAccessRule($fileRule)
    [IO.File]::SetAccessControl($assemblyPath, $fileAcl)
  }
  if ($Mode -eq 'reuse' -or $reader) {
    if (-not [IO.File]::Exists($assemblyPath)) {
      throw 'uia-type-assembly-missing'
    }
    $file = Get-Item -LiteralPath $assemblyPath -Force
    if ($file.PSIsContainer -or
        ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw 'uia-type-assembly-reparse'
    }
    $acl = [IO.File]::GetAccessControl($assemblyPath)
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    if (-not $acl.AreAccessRulesProtected -or
        $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $currentSid.Value -or
        $rules.Count -ne 1 -or
        $rules[0].IdentityReference.Value -ne $currentSid.Value -or
        $rules[0].AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or
        $rules[0].FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or
        $rules[0].InheritanceFlags -ne [Security.AccessControl.InheritanceFlags]::None -or
        $rules[0].PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None -or
        $rules[0].IsInherited) {
      throw 'uia-type-assembly-acl'
    }
    if ($reader) { return $assemblyPath }
    $null = Add-Type -LiteralPath $assemblyPath -PassThru
  }
  if ($null -eq ($TypeName -as [type])) {
    throw 'uia-type-assembly-load'
  }
}
