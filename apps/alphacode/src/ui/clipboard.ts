export async function copyToClipboard(text: string): Promise<boolean> {
  const candidates: string[][] = process.platform === "win32"
    ? [["powershell.exe", "-NoLogo", "-NoProfile", "-Command", "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())"]]
    : process.platform === "darwin"
      ? [["pbcopy"]]
      : [["wl-copy"], ["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"]];

  for (const cmd of candidates) {
    try {
      const proc = Bun.spawn(cmd, {
        stdin: new Blob([text]),
        stdout: "ignore",
        stderr: "ignore",
      });
      if ((await proc.exited) === 0) return true;
    } catch {
      // Try next clipboard binary.
    }
  }
  return false;
}
