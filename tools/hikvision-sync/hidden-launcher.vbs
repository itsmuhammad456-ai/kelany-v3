' Kelany fingerprint sync silent launcher.
' wscript.exe has no console, so PowerShell never flashes a blue window.
Option Explicit
Dim shell, command, i, arg
If WScript.Arguments.Count = 0 Then WScript.Quit 2
Set shell = CreateObject("WScript.Shell")
command = ""
For i = 0 To WScript.Arguments.Count - 1
    arg = WScript.Arguments(i)
    If Len(command) > 0 Then command = command & " "
    command = command & Chr(34) & Replace(arg, Chr(34), Chr(34) & Chr(34)) & Chr(34)
Next
shell.Run command, 0, False
