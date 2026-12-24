using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

public static class TerminalDesktopWorker
{
    const int MaxImageBytes = 4 * 1024 * 1024;
    const uint KeyUp = 2, KeyUnicode = 4, KeyExtended = 1;
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static readonly Stream Output = Console.OpenStandardOutput();
    static readonly Encoding Utf8 = new UTF8Encoding(false);

    [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct Point { public int X, Y; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct MonitorInfo
    {
        public uint Size;
        public Rect Bounds, WorkArea;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Device;
    }
    sealed class WindowTarget
    {
        public uint processId, threadId, dpi;
        public string monitor;
    }
    delegate bool WindowCallback(IntPtr window, IntPtr data);
    [StructLayout(LayoutKind.Sequential)] struct Mouse { public int X, Y; public uint Data, Flags, Time; public UIntPtr Extra; }
    [StructLayout(LayoutKind.Sequential)] struct Key { public ushort Vk, Scan; public uint Flags, Time; public UIntPtr Extra; }
    [StructLayout(LayoutKind.Explicit)] struct EventData
    {
        [FieldOffset(0)] public Mouse Mouse;
        [FieldOffset(0)] public Key Key;
    }
    [StructLayout(LayoutKind.Sequential)] struct Event { public uint Type; public EventData Data; }

    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback, IntPtr data);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr window, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, uint attribute, out Rect value, uint size);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, uint attribute, out uint value, uint size);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect bounds);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int capacity);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint threadId);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder name, int size, out int needed);
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr window, IntPtr dc);
    [DllImport("gdi32.dll")] static extern int SetStretchBltMode(IntPtr dc, int mode);
    [DllImport("gdi32.dll")] static extern bool SetBrushOrgEx(IntPtr dc, int x, int y, IntPtr previous);
    [DllImport("gdi32.dll")] static extern bool StretchBlt(IntPtr target, int x, int y, int width, int height,
        IntPtr source, int sourceX, int sourceY, int sourceWidth, int sourceHeight, uint rasterOperation);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Event[] events, int size);

    public static void Run()
    {
        try
        {
            var perMonitor = new IntPtr(-4);
            if (!SetProcessDpiAwarenessContext(perMonitor) && SetThreadDpiAwarenessContext(perMonitor) == IntPtr.Zero)
                SetProcessDPIAware();
        }
        catch (EntryPointNotFoundException) { SetProcessDPIAware(); }
        Write(new { ok = true }, null);
        string line;
        while ((line = Console.ReadLine()) != null)
        {
            try
            {
                var request = Json.Deserialize<Dictionary<string, object>>(line);
                var args = Object(request["args"]);
                string method = (string)request["method"];
                CheckDesktop();
                byte[] image = null;
                object value;
                if (method == "windows") value = Windows(args);
                else if (method == "capture") value = Capture(args, out image);
                else if (method == "inspect") value = Inspect(args);
                else if (method == "confirm")
                {
                    var window = Window(args, false);
                    RequireTarget(Target(window), Object(args["target"]));
                    value = Wait(window, Object(args["waitFor"]), Number(args, "timeoutMs", 1000));
                }
                else if (method == "input") value = Input(args, out image);
                else throw new Fault("INVALID_ARGUMENT", "Unknown desktop operation.");
                Write(new { ok = true, value = value, size = image == null ? 0 : image.Length }, image);
            }
            catch (Fault fault) { Write(new { ok = false, code = fault.Code, message = fault.Message }, null); }
            catch (ElementNotAvailableException) { Write(new { ok = false, code = "UNAVAILABLE", message = "Desktop element is no longer available." }, null); }
            catch (Exception error) { Write(new { ok = false, code = "DEVICE_ERROR", message = "Windows desktop operation failed: " + error.GetType().Name }, null); }
        }
    }

    static void Write(object value, byte[] image)
    {
        var header = Utf8.GetBytes(Json.Serialize(value) + "\n");
        Output.Write(header, 0, header.Length);
        if (image != null) Output.Write(image, 0, image.Length);
        Output.Flush();
    }

    static void CheckDesktop()
    {
        var input = OpenInputDesktop(0, false, 1);
        if (input == IntPtr.Zero) throw new Fault("UNAVAILABLE", "The interactive desktop is unavailable.");
        try
        {
            if (DesktopName(input) != "Default" || DesktopName(GetThreadDesktop(GetCurrentThreadId())) != "Default")
                throw new Fault("UNAVAILABLE", "The Windows user desktop is not active.");
        }
        finally { CloseDesktop(input); }
    }

    static string DesktopName(IntPtr desktop)
    {
        int needed;
        var name = new StringBuilder(128);
        return GetUserObjectInformation(desktop, 2, name, name.Capacity * 2, out needed) ? name.ToString() : "";
    }

    static IntPtr Window(Dictionary<string, object> args, bool foreground)
    {
        var current = GetForegroundWindow();
        long id;
        if (!long.TryParse(Text(args, "windowId", current.ToInt64().ToString()), out id))
            throw new Fault("INVALID_ARGUMENT", "The window ID is outside the supported range.");
        var window = new IntPtr(id);
        if (window == IntPtr.Zero || !IsWindow(window)) throw new Fault("UNAVAILABLE", "The target window no longer exists.");
        if (IsIconic(window)) throw new Fault("UNAVAILABLE", "The target window is minimized. Restore it before capture or input.");
        if (!IsWindowVisible(window) || IsCloaked(window)) throw new Fault("UNAVAILABLE", "The target window is hidden or on another virtual desktop.");
        if (foreground) RequireForeground(window);
        return window;
    }

    static void RequireForeground(IntPtr window)
    {
        if (GetForegroundWindow() != window)
            throw new Fault("RESOURCE_BUSY", "The target window is no longer in the foreground.");
    }

    static Rectangle WindowBounds(IntPtr window)
    {
        Rect r;
        // DWM 的可见窗口边界是物理像素，排除不可见的缩放边框。
        if (DwmGetWindowAttribute(window, 9, out r, (uint)Marshal.SizeOf(typeof(Rect))) != 0 && !GetWindowRect(window, out r))
            throw new Fault("UNAVAILABLE", "The window has no visible bounds.");
        if (r.Left >= r.Right || r.Top >= r.Bottom)
            throw new Fault("UNAVAILABLE", "The window has no visible bounds.");
        return Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom);
    }

    static bool IsCloaked(IntPtr window)
    {
        uint cloaked;
        return DwmGetWindowAttribute(window, 14, out cloaked, sizeof(uint)) == 0 && cloaked != 0;
    }

    static WindowTarget Target(IntPtr window)
    {
        uint pid;
        uint tid = GetWindowThreadProcessId(window, out pid);
        if (tid == 0 || pid == 0) throw new Fault("UNAVAILABLE", "The target window no longer exists.");
        var monitor = new MonitorInfo { Size = (uint)Marshal.SizeOf(typeof(MonitorInfo)) };
        if (!GetMonitorInfo(MonitorFromWindow(window, 2), ref monitor)) throw new Fault("UNAVAILABLE", "The window monitor is unavailable.");
        uint dpi;
        try { dpi = GetDpiForWindow(window); }
        catch (EntryPointNotFoundException) { dpi = 96; }
        if (dpi == 0) throw new Fault("UNAVAILABLE", "The window DPI is unavailable.");
        return new WindowTarget { processId = pid, threadId = tid, dpi = dpi, monitor = monitor.Device };
    }

    static string Title(IntPtr window)
    {
        var title = new StringBuilder(513);
        GetWindowText(window, title, title.Capacity);
        return title.ToString();
    }

    static object Windows(Dictionary<string, object> args)
    {
        var windows = new List<object>();
        string filter = Text(args, "process", "");
        if (filter.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) filter = filter.Substring(0, filter.Length - 4);
        int limit = Number(args, "limit", 60);
        var foreground = GetForegroundWindow();
        bool truncated = false;
        EnumWindows((window, data) => {
            if (!IsWindowVisible(window) || IsCloaked(window)) return true;
            string title = Title(window);
            if (title.Length == 0 && window != foreground) return true;
            try
            {
                var target = Target(window);
                string name;
                try { using (var process = Process.GetProcessById((int)target.processId)) name = process.ProcessName; }
                catch (System.ComponentModel.Win32Exception) { name = ""; }
                catch (ArgumentException) { return true; }
                catch (InvalidOperationException) { return true; }
                if (filter.Length > 0 && !filter.Equals(name, StringComparison.OrdinalIgnoreCase)) return true;
                var bounds = WindowBounds(window);
                if (windows.Count == limit) { truncated = true; return false; }
                windows.Add(new { windowId = window.ToInt64().ToString(), process = Limit(name, 260), title,
                    target.processId, target.threadId, target.monitor, target.dpi, bounds = Bounds(bounds),
                    foreground = window == foreground, minimized = IsIconic(window) });
            }
            catch (Fault) { /* 枚举期间窗口可能已经关闭。 */ }
            return true;
        }, IntPtr.Zero);
        return new { windows, truncated };
    }

    static bool SameTarget(WindowTarget first, WindowTarget second)
    {
        return first.processId == second.processId && first.threadId == second.threadId
            && first.monitor == second.monitor && first.dpi == second.dpi;
    }

    static Rectangle DesktopBounds()
    {
        return new Rectangle(GetSystemMetrics(76), GetSystemMetrics(77), GetSystemMetrics(78), GetSystemMetrics(79));
    }

    static object Capture(Dictionary<string, object> args, out byte[] image)
    {
        image = null;
        var timer = Stopwatch.StartNew();
        bool fullDesktop = Text(args, "scope", "window") == "desktop";
        var window = Window(args, fullDesktop);
        var target = Target(window);
        var windowBounds = WindowBounds(window);
        var area = fullDesktop ? DesktopBounds() : windowBounds;
        if (args.ContainsKey("region"))
        {
            var crop = DecodeBounds(Object(args["region"]));
            crop.Offset(area.Location);
            if (!area.Contains(crop)) throw new Fault("INVALID_ARGUMENT", "The capture region is outside the selected source.");
            area = crop;
        }
        if (area.Width <= 0 || area.Height <= 0 || (long)area.Width * area.Height > 32 * 1024 * 1024)
            throw new Fault("INVALID_ARGUMENT", "Select a visible capture region of at most 32 megapixels.");
        double scale = Math.Min(1.0, Number(args, "maxEdge", 1280) / (double)Math.Max(area.Width, area.Height));
        int width = Math.Max(1, (int)Math.Round(area.Width * scale));
        int height = Math.Max(1, (int)Math.Round(area.Height * scale));
        bool png = Text(args, "format", "jpg") == "png";
        using (var frame = new Bitmap(width, height, PixelFormat.Format24bppRgb))
        {
            if (fullDesktop) CapturePixels(area, frame);
            else CaptureWindowPixels(window, windowBounds, area, frame);
            if (IsIconic(window) || WindowBounds(window) != windowBounds || !SameTarget(target, Target(window))
                || (fullDesktop && GetForegroundWindow() != window))
                throw new Fault("RESOURCE_BUSY", "The window or display changed during capture. Take another screenshot.");
            double captureMs = timer.Elapsed.TotalMilliseconds;
            timer.Restart();
            image = Encode(frame, png, Number(args, "quality", 82));
            return new { windowId = window.ToInt64().ToString(), bounds = Bounds(area), windowBounds = Bounds(windowBounds),
                         width = width, height = height, mimeType = png ? "image/png" : "image/jpeg",
                         captureMs = captureMs, encodeMs = timer.Elapsed.TotalMilliseconds, target };
        }
    }

    static void CaptureWindowPixels(IntPtr window, Rectangle windowBounds, Rectangle area, Bitmap frame)
    {
        Bitmap windowFrame;
        try { windowFrame = WindowGraphicsCapture.Capture(window); }
        catch (TimeoutException) { throw new Fault("UNAVAILABLE", "Windows Graphics Capture did not return a window frame."); }
        catch (COMException e) { throw new Fault("UNAVAILABLE", "Windows Graphics Capture could not capture this window (0x" + e.HResult.ToString("X8") + ")."); }
        catch (EntryPointNotFoundException) { throw new Fault("UNAVAILABLE", "This Windows version does not support window capture."); }
        catch (InvalidOperationException e) { throw new Fault("UNAVAILABLE", e.Message); }
        using (windowFrame)
        {
            if (windowFrame.Size != windowBounds.Size)
                throw new Fault("RESOURCE_BUSY", "The captured window size does not match its physical bounds. Take another screenshot.");
            var crop = new Rectangle(area.X - windowBounds.X, area.Y - windowBounds.Y, area.Width, area.Height);
            using (var graphics = Graphics.FromImage(frame))
            {
                graphics.InterpolationMode = InterpolationMode.HighQualityBilinear;
                graphics.DrawImage(windowFrame, new Rectangle(System.Drawing.Point.Empty, frame.Size), crop, GraphicsUnit.Pixel);
            }
        }
    }

    static void CapturePixels(Rectangle area, Bitmap frame)
    {
        using (var graphics = Graphics.FromImage(frame))
        {
            if (frame.Size == area.Size)
            {
                graphics.CopyFromScreen(area.Location, System.Drawing.Point.Empty, area.Size);
                return;
            }

            // 缩放时直接写入目标尺寸的位图。驱动无法拉伸时再读取完整区域。
            var screen = GetDC(IntPtr.Zero);
            if (screen != IntPtr.Zero)
            {
                try
                {
                    var target = graphics.GetHdc();
                    try
                    {
                        const int halftone = 4;
                        const uint sourceCopy = 0x00cc0020;
                        SetStretchBltMode(target, halftone);
                        SetBrushOrgEx(target, 0, 0, IntPtr.Zero);
                        if (StretchBlt(target, 0, 0, frame.Width, frame.Height,
                            screen, area.X, area.Y, area.Width, area.Height, sourceCopy)) return;
                    }
                    finally { graphics.ReleaseHdc(target); }
                }
                finally { ReleaseDC(IntPtr.Zero, screen); }
            }

            using (var original = new Bitmap(area.Width, area.Height, PixelFormat.Format24bppRgb))
            {
                using (var capture = Graphics.FromImage(original))
                    capture.CopyFromScreen(area.Location, System.Drawing.Point.Empty, area.Size);
                graphics.InterpolationMode = InterpolationMode.HighQualityBilinear;
                graphics.DrawImage(original, 0, 0, frame.Width, frame.Height);
            }
        }
    }

    static byte[] Encode(Bitmap bitmap, bool png, int quality)
    {
        using (var buffer = new MemoryStream())
        {
            if (png) bitmap.Save(buffer, ImageFormat.Png);
            else using (var options = new EncoderParameters(1))
            {
                var encoder = ImageCodecInfo.GetImageEncoders().First(item => item.FormatID == ImageFormat.Jpeg.Guid);
                options.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
                bitmap.Save(buffer, encoder, options);
            }
            if (buffer.Length > MaxImageBytes) throw new Fault("PAYLOAD_TOO_LARGE", "Reduce the capture size or select JPEG.");
            return buffer.ToArray();
        }
    }

    static object Inspect(Dictionary<string, object> args)
    {
        var window = Window(args, false);
        var title = new StringBuilder(512);
        GetWindowText(window, title, title.Capacity);
        int limit = Number(args, "limit", 60);
        var elements = new List<object>();
        // 一次读取当前节点所需的属性和模式，减少跨进程 UIA 调用。
        var cache = new CacheRequest { TreeScope = TreeScope.Element, AutomationElementMode = AutomationElementMode.Full };
        cache.Add(AutomationElement.AutomationIdProperty);
        cache.Add(AutomationElement.NameProperty);
        cache.Add(AutomationElement.ControlTypeProperty);
        cache.Add(AutomationElement.IsEnabledProperty);
        cache.Add(AutomationElement.IsPasswordProperty);
        cache.Add(InvokePattern.Pattern);
        var root = AutomationElement.FromHandle(window).GetUpdatedCache(cache);
        bool truncated = Walk(root, 0, limit, elements, cache);
        return new { windowId = window.ToInt64().ToString(), title = title.ToString(), target = Target(window), bounds = Bounds(WindowBounds(window)),
                     elements = elements, truncated = truncated };
    }

    static bool Walk(AutomationElement element, int depth, int limit, List<object> elements, CacheRequest cache)
    {
        if (element == null) return false;
        if (elements.Count >= limit) return true;
        var state = element.Cached;
        object pattern;
        elements.Add(new {
            automationId = Limit(state.AutomationId, 256), name = state.IsPassword ? "" : Limit(state.Name, 512),
            role = state.ControlType.ProgrammaticName, enabled = state.IsEnabled, depth = depth,
            invokable = element.TryGetCachedPattern(InvokePattern.Pattern, out pattern)
        });
        var walker = TreeWalker.ControlViewWalker;
        var child = walker.GetFirstChild(element, cache);
        if (depth >= 8) return child != null;
        bool truncated = false;
        for (; child != null; child = walker.GetNextSibling(child, cache))
        {
            if (elements.Count >= limit) return true;
            truncated = Walk(child, depth + 1, limit, elements, cache) || truncated;
        }
        return truncated;
    }

    static void RequireTarget(WindowTarget target, Dictionary<string, object> saved)
    {
        if (target.processId != Number(saved, "processId", 0) || target.threadId != Number(saved, "threadId", 0)
            || target.dpi != Number(saved, "dpi", 0) || target.monitor != Text(saved, "monitor", ""))
            throw new Fault("RESOURCE_BUSY", "The window identity, display or DPI changed. Take another screenshot.");
    }

    static object Input(Dictionary<string, object> args, out byte[] image)
    {
        image = null;
        var timer = Stopwatch.StartNew();
        var action = Object(args["action"]);
        string kind = Text(action, "kind", "");
        // 只有显式前台请求可进入系统输入路径。backgroundInvoke 是内部 UIA 控件调用。
        if (kind != "backgroundInvoke" && Text(args, "delivery", "") != "foreground")
            throw new Fault("INVALID_ARGUMENT", "Foreground input requires explicit selection.");
        var window = Window(args, kind != "focus" && kind != "activate" && kind != "backgroundInvoke");
        var target = Target(window);
        if (action.ContainsKey("target")) RequireTarget(target, Object(action["target"]));
        switch (kind)
        {
            case "focus":
                if (!SetForegroundWindow(window) && GetForegroundWindow() != window)
                {
                    // 前台切换可能被系统策略拒绝。尝试标准辅助功能接口，并以实际前台句柄为准。
                    try { AutomationElement.FromHandle(window).SetFocus(); }
                    catch (InvalidOperationException) { }
                    catch (COMException) { }
                }
                RequireForeground(window);
                break;
            case "activate":
            case "move":
            case "drag":
            case "click":
            case "scroll":
                var expected = DecodeBounds(Object(action["windowBounds"]));
                var point = new Point { X = Number(action, "x", 0), Y = Number(action, "y", 0) };
                if (WindowBounds(window) != expected || !expected.Contains(point.X, point.Y) || GetAncestor(WindowFromPoint(point), 2) != window)
                    throw new Fault("RESOURCE_BUSY", "The window bounds or input target changed. Take another screenshot.");
                var end = new Point { X = Number(action, "toX", 0), Y = Number(action, "toY", 0) };
                if (kind == "drag" && (!expected.Contains(end.X, end.Y) || GetAncestor(WindowFromPoint(end), 2) != window))
                    throw new Fault("RESOURCE_BUSY", "Drag endpoint outside target window.");
                if (!SetCursorPos(point.X, point.Y)) throw new Fault("UNAVAILABLE", "Windows could not move the pointer.");
                if (kind != "activate") RequireForeground(window);
                if (WindowBounds(window) != expected || GetAncestor(WindowFromPoint(point), 2) != window)
                    throw new Fault("RESOURCE_BUSY", "The window moved or another window covered the input point.");
                if (kind == "activate")
                {
                    // 只在调用者明确选中的标准标题栏上点击，不允许激活操作落在内容或关闭按钮上。
                    IntPtr hit;
                    var packed = new IntPtr((point.Y << 16) | (point.X & 65535));
                    if (SendMessageTimeout(window, 0x84, IntPtr.Zero, packed, 2, 250, out hit) == IntPtr.Zero
                        || hit.ToInt32() != 2 || WindowFromPoint(point) != window || WindowBounds(window) != expected)
                        throw new Fault("RESOURCE_BUSY", "Choose a visible caption point on the selected window.");
                    Send(new[] { MouseEvent(2), MouseEvent(4) });
                    for (int i = 0; i < 20 && GetForegroundWindow() != window; i++) Thread.Sleep(10);
                    RequireForeground(window);
                    break;
                }
                if (kind == "move") break;
                if (kind == "scroll") Send(new[] { MouseEvent(0x0800, unchecked((uint)(Number(action, "ticks", 0) * 120))) });
                else
                {
                    uint down = Text(action, "button", "left") == "right" ? 8u : Text(action, "button", "left") == "middle" ? 32u : 2u;
                    if (kind == "click") Send(new[] { MouseEvent(down), MouseEvent(down * 2) });
                    else
                    {
                        // 拖拽是单个有界动作，异常和焦点丢失时也要松开按钮。
                        Send(new[] { MouseEvent(down) });
                        try
                        {
                            for (int step = 1; step <= 10; step++)
                            {
                                RequireForeground(window);
                                if (!SetCursorPos(point.X + (end.X - point.X) * step / 10,
                                                  point.Y + (end.Y - point.Y) * step / 10))
                                    throw new Fault("UNAVAILABLE", "Drag interrupted.");
                                Thread.Sleep(10);
                            }
                        }
                        finally { Send(new[] { MouseEvent(down * 2) }); }
                    }
                }
                break;
            case "type":
                var text = new List<Event>();
                foreach (char c in Text(action, "text", "")) { text.Add(KeyEvent(0, c, KeyUnicode)); text.Add(KeyEvent(0, c, KeyUnicode | KeyUp)); }
                Send(text.ToArray());
                break;
            case "key":
                var keys = new List<Event>();
                var modifiers = new List<int>();
                if (action.ContainsKey("modifiers")) foreach (object entry in (System.Collections.IEnumerable)action["modifiers"])
                    modifiers.Add((string)entry == "ctrl" ? 0x11 : (string)entry == "shift" ? 0x10 : (string)entry == "alt" ? 0x12 : 0x5b);
                foreach (int modifier in modifiers.Distinct()) keys.Add(KeyEvent(modifier, 0, 0));
                int key = Number(action, "key", 0);
                keys.Add(KeyEvent(key, 0, 0)); keys.Add(KeyEvent(key, 0, KeyUp));
                foreach (int modifier in modifiers.Distinct().Reverse()) keys.Add(KeyEvent(modifier, 0, KeyUp));
                Send(keys.ToArray());
                break;
            case "backgroundInvoke":
            case "invoke":
                var control = Find(window, Text(action, "automationId", ""));
                object invoke;
                if (control == null || !control.Current.IsEnabled || !control.TryGetCurrentPattern(InvokePattern.Pattern, out invoke))
                    throw new Fault("UNAVAILABLE", "An enabled, invokable control was not found.");
                if (kind == "invoke") RequireForeground(window);
                else if (control.Current.IsPassword || control.Current.Name != Text(action, "name", "")
                    || control.Current.ControlType.ProgrammaticName != Text(action, "role", ""))
                    throw new Fault("RESOURCE_BUSY", "Control changed. Refresh the snapshot.");
                ((InvokePattern)invoke).Invoke();
                break;
            default:
                throw new Fault("INVALID_ARGUMENT", "Unknown desktop input action.");
        }
        var outcome = new Dictionary<string, object> { { "applied", true }, { "applyMs", timer.Elapsed.TotalMilliseconds } };
        bool afterCapture = args.ContainsKey("afterCapture") && (bool)args["afterCapture"];
        if (args.ContainsKey("waitFor")) outcome["confirmation"] = Wait(window, Object(args["waitFor"]), Number(args, "timeoutMs", 1000));
        if (!afterCapture) return new { outcome };
        // 输入已送出，截图失败时仍返回应用状态，避免调用方重复输入。
        if (!args.ContainsKey("waitFor")) Thread.Sleep(150);
        try
        {
            var current = Target(window);
            if (target.processId != current.processId || target.threadId != current.threadId)
                throw new Fault("UNAVAILABLE", "The original window closed after input.");
            var captureArgs = new Dictionary<string, object> { { "windowId", window.ToInt64().ToString() } };
            var capture = Capture(captureArgs, out image);
            return new { outcome, capture };
        }
        catch (Exception error)
        {
            image = null;
            var fault = error as Fault;
            outcome["captureError"] = fault != null
                ? new { code = fault.Code, message = fault.Message }
                : new { code = "DEVICE_ERROR", message = "Windows could not capture the window after input." };
            return new { outcome };
        }
    }

    static object Wait(IntPtr window, Dictionary<string, object> condition, int timeLimit)
    {
        var timer = Stopwatch.StartNew();
        object value = null;
        bool matched;
        do
        {
            try
            {
                var control = Find(window, Text(condition, "automationId", ""));
                value = ReadProperty(control, Text(condition, "property", ""));
            }
            catch (ElementNotAvailableException) { value = null; }
            matched = value != null && value.Equals(condition["equals"]);
            if (matched || timer.ElapsedMilliseconds >= timeLimit) break;
            Thread.Sleep((int)Math.Min(25, Math.Max(1, timeLimit - timer.ElapsedMilliseconds)));
        } while (true);
        var result = new Dictionary<string, object> { { "matched", matched }, { "elapsedMs", timer.Elapsed.TotalMilliseconds } };
        if (value != null) result["actual"] = value;
        return result;
    }

    static AutomationElement Find(IntPtr window, string id)
    {
        var root = AutomationElement.FromHandle(window);
        var matches = root.FindAll(TreeScope.Subtree, new PropertyCondition(AutomationElement.AutomationIdProperty, id));
        if (matches.Count > 1) throw new Fault("INVALID_ARGUMENT", "Automation ID is ambiguous in the selected window.");
        return matches.Count == 1 ? matches[0] : null;
    }

    static object ReadProperty(AutomationElement control, string property)
    {
        if (control == null) return null;
        var state = control.Current;
        if (property == "enabled") return state.IsEnabled;
        if (state.IsPassword) return null;
        if (property == "name") return Limit(state.Name, 1024);
        object pattern;
        return control.TryGetCurrentPattern(ValuePattern.Pattern, out pattern) ? Limit(((ValuePattern)pattern).Current.Value, 1024) : null;
    }

    static void Send(Event[] events)
    {
        if (SendInput((uint)events.Length, events, Marshal.SizeOf(typeof(Event))) != events.Length)
            throw new Fault("UNAVAILABLE", "Windows did not accept the complete input sequence.");
    }
    static Event MouseEvent(uint flags, uint data = 0) { return new Event { Data = new EventData { Mouse = new Mouse { Flags = flags, Data = data } } }; }
    static Event KeyEvent(int key, ushort scan, uint flags)
    {
        if ((key >= 0x21 && key <= 0x2e) || key == 0x5b) flags |= KeyExtended;
        return new Event { Type = 1, Data = new EventData { Key = new Key { Vk = (ushort)key, Scan = scan, Flags = flags } } };
    }
    static object Bounds(Rectangle rect) { return new { x = rect.X, y = rect.Y, width = rect.Width, height = rect.Height }; }
    static Rectangle DecodeBounds(Dictionary<string, object> o) { return new Rectangle(Number(o, "x", 0), Number(o, "y", 0), Number(o, "width", 0), Number(o, "height", 0)); }
    static string Limit(string s, int n) { return s == null ? "" : s.Length > n ? s.Substring(0, n) : s; }
    static Dictionary<string, object> Object(object value) { return (Dictionary<string, object>)value; }
    static string Text(Dictionary<string, object> o, string key, string fallback) { return o.ContainsKey(key) ? (string)o[key] : fallback; }
    static int Number(Dictionary<string, object> o, string key, int fallback) { return o.ContainsKey(key) ? Convert.ToInt32(o[key]) : fallback; }
    sealed class Fault : Exception
    {
        public readonly string Code;
        public Fault(string code, string message) : base(message) { Code = code; }
    }
}
