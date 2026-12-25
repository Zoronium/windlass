import { clean, executable } from './safety.ts'
// One native Windows notification.
import { execFile } from 'node:child_process'

// Windows only shows toasts for a registered app; this is Windows PowerShell's own ID.
const APP_ID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'

// Constant, and free of double quotes so it survives command-line quoting.
// Windows PowerShell 5.1: PowerShell 7 cannot load WinRT types this way.
const SCRIPT = `$ErrorActionPreference = 'Stop'
$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
$null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml('<toast><visual><binding template=''ToastGeneric''><text/><text/></binding></visual></toast>')
$text = $xml.GetElementsByTagName('text')
$null = $text.Item(0).AppendChild($xml.CreateTextNode($env:WINDLASS_TOAST_TITLE))
$null = $text.Item(1).AppendChild($xml.CreateTextNode($env:WINDLASS_TOAST_BODY))
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${APP_ID}').Show([Windows.UI.Notifications.ToastNotification]::new($xml))`

export function toastCommand(title: string, body: string): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  return {
    command: executable('powershell'),
    args: ['-NoProfile', '-NonInteractive', '-Command', SCRIPT],
    env: { ...process.env, WINDLASS_TOAST_TITLE: clean(title, 200), WINDLASS_TOAST_BODY: clean(body, 1000) },
  }
}

/** Never rejects: a missed notification must not stop the supervisor. */
export function toast(title: string, body: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const { command, args, env } = toastCommand(title, body)
      execFile(command, args, { env, timeout: 10_000, windowsHide: true }, (error) => resolve(!error))
    } catch {
      resolve(false)
    }
  })
}
