import { randomUUID } from "node:crypto";
import { rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ClipboardImageFile {
  readonly path: string;
  readonly cleanup: () => Promise<void>;
}

async function runCommand(cmd: string[], timeoutMs = 5000): Promise<{ exitCode: number; stdout: Uint8Array }> {
  try {
    const proc = Bun.spawn(cmd, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const timer = setTimeout(() => {
      try { proc.kill(); } catch { /* Already exited. */ }
    }, timeoutMs);
    try {
      const [exitCode, stdout] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).bytes(),
      ]);
      return { exitCode, stdout };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { exitCode: 1, stdout: new Uint8Array() };
  }
}

async function fileNonEmpty(path: string): Promise<boolean> {
  try {
    return (await stat(path)).size > 8;
  } catch {
    return false;
  }
}

export async function readClipboardImage(): Promise<ClipboardImageFile | undefined> {
  const filePath = join(tmpdir(), `alphacode-clipboard-${randomUUID().slice(0, 8)}.png`);
  const cleanup = async () => {
    try { await rm(filePath, { force: true }); } catch { /* Best-effort temp cleanup. */ }
  };

  if (process.platform === "win32") {
    const escapedPath = filePath.replace(/'/g, "''");
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms;",
      "Add-Type -AssemblyName System.Drawing;",
      "if ([System.Windows.Forms.Clipboard]::ContainsImage()) {",
      "  $img = [System.Windows.Forms.Clipboard]::GetImage();",
      `  if ($null -ne $img) { $img.Save('${escapedPath}', [System.Drawing.Imaging.ImageFormat]::Png); $img.Dispose(); exit 0 }`,
      "}",
      "exit 1",
    ].join(" ");
    const res = await runCommand(["powershell.exe", "-NoProfile", "-NonInteractive", "-STA", "-Command", script]);
    if (res.exitCode === 0 && await fileNonEmpty(filePath)) return { path: filePath, cleanup };
    await cleanup();
    return undefined;
  }

  if (process.platform === "darwin") {
    const pngpaste = await runCommand(["pngpaste", filePath]);
    if (pngpaste.exitCode === 0 && await fileNonEmpty(filePath)) return { path: filePath, cleanup };
    const escapedPath = filePath.replace(/"/g, '\\"');
    const osa = await runCommand([
      "osascript",
      "-e",
      `set f to open for access POSIX file "${escapedPath}" with write permission`,
      "-e",
      "try",
      "-e",
      "write (the clipboard as «class PNGf») to f",
      "-e",
      "close access f",
      "-e",
      "on error",
      "-e",
      "close access f",
      "-e",
      "error number -128",
      "-e",
      "end try",
    ]);
    if (osa.exitCode === 0 && await fileNonEmpty(filePath)) return { path: filePath, cleanup };
    await cleanup();
    return undefined;
  }

  // Linux: try Wayland wl-paste then X11 xclip.
  const wayland = await runCommand(["wl-paste", "--no-newline", "--type", "image/png"]);
  if (wayland.exitCode === 0 && wayland.stdout.byteLength > 8) {
    await Bun.write(filePath, wayland.stdout);
    return { path: filePath, cleanup };
  }
  const xclip = await runCommand(["xclip", "-selection", "clipboard", "-t", "image/png", "-o"]);
  if (xclip.exitCode === 0 && xclip.stdout.byteLength > 8) {
    await Bun.write(filePath, xclip.stdout);
    return { path: filePath, cleanup };
  }
  await cleanup();
  return undefined;
}

export async function readClipboardText(): Promise<string | undefined> {
  if (process.platform === "win32") {
    const script = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $t = Get-Clipboard -Raw; if ($null -ne $t) { [Console]::Out.Write($t) }";
    const res = await runCommand(["powershell.exe", "-NoProfile", "-NonInteractive", "-STA", "-Command", script]);
    if (res.exitCode !== 0) return undefined;
    const text = new TextDecoder("utf-8").decode(res.stdout);
    return text || undefined;
  }
  if (process.platform === "darwin") {
    const res = await runCommand(["pbpaste"]);
    if (res.exitCode !== 0) return undefined;
    const text = new TextDecoder("utf-8").decode(res.stdout);
    return text || undefined;
  }
  for (const cmd of [["wl-paste", "--no-newline"], ["xclip", "-selection", "clipboard", "-o"], ["xsel", "--clipboard", "--output"]]) {
    const res = await runCommand(cmd);
    if (res.exitCode === 0) {
      const text = new TextDecoder("utf-8").decode(res.stdout);
      if (text) return text;
    }
  }
  return undefined;
}
