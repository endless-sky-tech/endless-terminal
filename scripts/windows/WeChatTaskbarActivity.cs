using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Windows.Automation;
using System.Windows.Forms;

namespace Endlesst
{
    public sealed class WeChatTaskbarActivity : NativeWindow, IDisposable
    {
        private const int ShellFlash = 0x8006;
        private static readonly PropertyCondition TaskbarButton = new PropertyCondition(
            AutomationElement.ClassNameProperty, "Taskbar.TaskListButtonAutomationPeer");
        private readonly int shellMessage;
        private readonly HashSet<IntPtr> flashes = new HashSet<IntPtr>();
        private readonly Dictionary<IntPtr, DateTime> lastAttention = new Dictionary<IntPtr, DateTime>();
        private Dictionary<IntPtr, bool> buttons;
        private DateTime nextScan;

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int RegisterWindowMessage(string name);
        [DllImport("user32.dll")] private static extern bool RegisterShellHookWindow(IntPtr handle);
        [DllImport("user32.dll")] private static extern bool DeregisterShellHookWindow(IntPtr handle);
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr handle, out uint pid);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr FindWindow(string className, string name);

        public WeChatTaskbarActivity()
        {
            shellMessage = RegisterWindowMessage("SHELLHOOK");
            if (shellMessage == 0) return;
            CreateHandle(new CreateParams { Caption = "Endlesst WeChat observer" });
            HookRegistered = RegisterShellHookWindow(Handle);
        }

        public bool HookRegistered { get; private set; }
        public bool AttentionRequested { get; private set; }

        protected override void WndProc(ref Message message)
        {
            // 系统只向自有隐藏窗口送达通知。窗口归属用进程确认。
            if (message.Msg == shellMessage && message.WParam.ToInt64() == ShellFlash && IsWeChatWindow(message.LParam))
                flashes.Add(message.LParam);
            base.WndProc(ref message);
        }

        public string Poll()
        {
            if (HookRegistered) Application.DoEvents();
            var now = DateTime.UtcNow;
            string signal = null;
            foreach (var window in flashes)
                if (Observe(window, now)) signal = "taskbar_flash";
            flashes.Clear();

            if (now < nextScan) return signal;
            nextScan = now.AddSeconds(1);
            var current = ReadButtons();
            if (current == null) return signal;
            AttentionRequested = false;
            foreach (var button in current)
            {
                if (!button.Value) continue;
                AttentionRequested = true;
                bool previous;
                if (buttons != null && buttons.TryGetValue(button.Key, out previous) && !previous && Observe(button.Key, now))
                    if (signal == null) signal = "taskbar_attention";
            }
            buttons = current;
            return signal;
        }

        private bool Observe(IntPtr window, DateTime now)
        {
            DateTime previous;
            var observed = lastAttention.TryGetValue(window, out previous);
            if (!observed && lastAttention.Count >= 32) lastAttention.Clear();
            lastAttention[window] = now;
            return !observed || now - previous >= TimeSpan.FromSeconds(2);
        }

        private static Dictionary<IntPtr, bool> ReadButtons()
        {
            var taskbar = FindWindow("Shell_TrayWnd", null);
            if (taskbar == IntPtr.Zero) return null;
            try
            {
                var root = AutomationElement.FromHandle(taskbar);
                if (root == null) return null;
                var result = new Dictionary<IntPtr, bool>();
                foreach (AutomationElement button in root.FindAll(TreeScope.Descendants, TaskbarButton))
                {
                    var current = button.Current;
                    var id = current.AutomationId ?? "";
                    const string prefix = "Window: 0x";
                    long handle;
                    if (!id.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ||
                        !long.TryParse(id.Substring(prefix.Length), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out handle))
                        continue;
                    var window = new IntPtr(handle);
                    if (!IsWeChatWindow(window)) continue;
                    var help = current.HelpText ?? "";
                    result[window] = help.Contains("\u5DF2\u8BF7\u6C42\u6CE8\u610F") ||
                        help.IndexOf("attention", StringComparison.OrdinalIgnoreCase) >= 0;
                }
                return result;
            }
            catch (ElementNotAvailableException) { return null; }
            catch (COMException) { return null; }
        }

        private static bool IsWeChatWindow(IntPtr window)
        {
            uint pid;
            if (GetWindowThreadProcessId(window, out pid) == 0 || pid == 0) return false;
            try
            {
                using (var process = Process.GetProcessById((int)pid))
                    return string.Equals(process.ProcessName, "Weixin", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(process.ProcessName, "WeChat", StringComparison.OrdinalIgnoreCase);
            }
            catch (ArgumentException) { return false; }
            catch (InvalidOperationException) { return false; }
        }

        public void Dispose()
        {
            if (HookRegistered) DeregisterShellHookWindow(Handle);
            if (Handle != IntPtr.Zero) DestroyHandle();
            HookRegistered = false;
        }
    }
}
