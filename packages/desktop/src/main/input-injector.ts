import { clipboard } from 'electron';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * Types text into whatever window currently has focus.
 *
 * Strategy: put the text on the clipboard and synthesise the platform's paste
 * shortcut. This is the only approach that reliably handles Chinese/emoji —
 * virtual-key injection cannot type arbitrary Unicode. The previous clipboard
 * contents are restored afterwards.
 */
export async function typeText(text: string, opts: { submit?: boolean } = {}): Promise<{ ok: boolean; error?: string }> {
  if (!text) return { ok: true };
  const previous = clipboard.readText();
  clipboard.writeText(text);

  try {
    await pasteShortcut();
    if (opts.submit) {
      await new Promise((r) => setTimeout(r, 120));
      await pressEnter();
    }
    // Give the target app a moment to read the clipboard before restoring it.
    await new Promise((r) => setTimeout(r, 350));
    if (previous) clipboard.writeText(previous);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

async function pasteShortcut(): Promise<void> {
  if (process.platform === 'win32') {
    await run(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('^v')",
      ],
      { windowsHide: true, timeout: 8000 },
    );
    return;
  }
  if (process.platform === 'darwin') {
    await run('osascript', ['-e', 'tell application "System Events" to keystroke "v" using command down'], { timeout: 8000 });
    return;
  }
  await run('xdotool', ['key', '--clearmodifiers', 'ctrl+v'], { timeout: 8000 });
}

async function pressEnter(): Promise<void> {
  if (process.platform === 'win32') {
    await run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', "[System.Windows.Forms.SendKeys]::SendWait('{ENTER}')"],
      { windowsHide: true, timeout: 8000 },
    );
    return;
  }
  if (process.platform === 'darwin') {
    await run('osascript', ['-e', 'tell application "System Events" to key code 36'], { timeout: 8000 });
    return;
  }
  await run('xdotool', ['key', 'Return'], { timeout: 8000 });
}
