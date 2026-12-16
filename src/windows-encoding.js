// Process-local settings only: neither the user's PowerShell profile nor the
// Windows system code page is changed. Explicit -Encoding still takes precedence.
export const POWERSHELL_UTF8 = "[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $OutputEncoding=[Console]::OutputEncoding; $PSDefaultParameterValues['Get-Content:Encoding']='utf8';";

export const WINDOWS_ENCODING_HANDOFF = `## Windows text encoding
Project text and Orchestrator files (including .ao/SESSION.md) use UTF-8. Prefer a file-read tool, or explicitly use Get-Content -Encoding utf8 when reading them in PowerShell. Windows PowerShell 5.1 otherwise reads BOM-less UTF-8 as the legacy ANSI code page and corrupts Vietnamese before it reaches your output.
For every PowerShell command that handles text, initialize the process first:
\`\`\`powershell
${POWERSHELL_UTF8}
\`\`\`
Then run the requested commands. This also preserves Unicode in piped native-tool output. If a particular input file uses a known different encoding, specify that encoding explicitly. Preserve existing file encodings when editing. If text looks like mojibake, reread the source with the correct encoding before interpreting its contents.
`;
