using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Windows.Automation;

namespace Endlesst
{
    public sealed class WeChatSnapshot
    {
        public string State { get; set; }
        public int Rows { get; set; }
        public int Changed { get; set; }
    }

    public sealed class WeChatActivity
    {
        private const int MaxSessions = 512;
        private static readonly Regex Unread = new Regex(@"^(?:\[\s*(\d+)\s*(?:\u6761)?\s*\]|(\d+)\s*\u6761(?:\u672A\u8BFB(?:\u6D88\u606F)?|\u65B0\u6D88\u606F))$");
        private static readonly PropertyCondition List = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.List);
        private static readonly PropertyCondition ListItem = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem);
        private static readonly PropertyCondition SessionCell = new PropertyCondition(AutomationElement.ClassNameProperty, "mmui::ChatSessionCell");
        private static readonly string[] ClockFormats = { "H:mm", "HH:mm" };
        private readonly Dictionary<string, Session> baseline = new Dictionary<string, Session>(StringComparer.Ordinal);
        private IntPtr window;
        private uint windowOwner;

        private sealed class Session
        {
            internal string Id;
            internal int UnreadCount;
            internal int Minute = -1;
            internal DateTime Seen;
        }

        private delegate bool WindowCallback(IntPtr handle, IntPtr parameter);
        [DllImport("user32.dll")] private static extern bool EnumWindows(WindowCallback callback, IntPtr parameter);
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr handle, out uint pid);

        public WeChatSnapshot Poll()
        {
            var now = DateTime.Now;
            uint owner;
            GetWindowThreadProcessId(window, out owner);
            if (owner != windowOwner) window = IntPtr.Zero;
            var rows = ReadWindow(window, now);
            if (rows.Count == 0)
            {
                var processIds = new HashSet<uint>();
                foreach (var name in new[] { "Weixin", "WeChat" })
                {
                    foreach (var process in Process.GetProcessesByName(name))
                        using (process) processIds.Add((uint)process.Id);
                }
                if (processIds.Count == 0) return Result("waiting_for_wechat", 0, 0);
                EnumWindows(delegate(IntPtr handle, IntPtr ignored)
                {
                    uint pid;
                    GetWindowThreadProcessId(handle, out pid);
                    if (handle == window || !processIds.Contains(pid)) return true;
                    var candidate = ReadWindow(handle, now);
                    if (candidate.Count <= rows.Count) return true;
                    rows = candidate;
                    window = handle;
                    windowOwner = pid;
                    return true;
                }, IntPtr.Zero);
            }
            return rows.Count == 0 ? Result("waiting_for_session_list", 0, 0) : Result("watching", rows.Count, Observe(rows, now));
        }

        private static List<Session> ReadWindow(IntPtr handle, DateTime now)
        {
            var best = new List<Session>();
            if (handle == IntPtr.Zero) return best;
            try
            {
                var root = AutomationElement.FromHandle(handle);
                if (root == null) return best;
                best = ReadRows(root.FindAll(TreeScope.Descendants, SessionCell), now, true);
                if (best.Count > 0) return best;
                foreach (AutomationElement list in root.FindAll(TreeScope.Descendants, List))
                {
                    var rows = ReadRows(list.FindAll(TreeScope.Children, ListItem), now, false);
                    if (rows.Count > best.Count) best = rows;
                }
            }
            catch (ElementNotAvailableException) { }
            catch (COMException) { }
            return best;
        }

        private static List<Session> ReadRows(AutomationElementCollection elements, DateTime now, bool knownCells)
        {
            var rows = new List<Session>();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (AutomationElement element in elements)
            {
                try
                {
                    var properties = element.Current;
                    var row = Parse(properties.AutomationId, properties.Name, now, knownCells);
                    if (row != null && seen.Add(row.Id)) rows.Add(row);
                }
                catch (ElementNotAvailableException) { }
                if (rows.Count >= MaxSessions) break;
            }
            return rows;
        }

        private static Session Parse(string id, string name, DateTime now, bool knownCell)
        {
            const string prefix = "session_item_";
            var stableId = !string.IsNullOrEmpty(id) && id.StartsWith(prefix, StringComparison.Ordinal) && id.Length > prefix.Length;
            // 已知会话控件或稳定会话 ID 用来排除导航列表和聊天记录列表。
            if (!stableId && !knownCell) return null;
            var lines = (name ?? "").Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
            if (!stableId && lines.Length == 0) return null;
            var row = new Session { Id = stableId ? id : prefix + lines[0].Trim(), Seen = now };
            for (var index = 1; index < lines.Length; index++)
            {
                var line = lines[index].Trim();
                var match = Unread.Match(line);
                int count;
                if (match.Success && int.TryParse(match.Groups[1].Success ? match.Groups[1].Value : match.Groups[2].Value, out count))
                    row.UnreadCount = Math.Max(row.UnreadCount, count);
                DateTime time;
                if (DateTime.TryParseExact(line, ClockFormats, CultureInfo.InvariantCulture, DateTimeStyles.None, out time))
                    row.Minute = time.Hour * 60 + time.Minute;
            }
            return row;
        }

        private int Observe(List<Session> rows, DateTime now)
        {
            var initialized = baseline.Count > 0;
            var minute = now.Hour * 60 + now.Minute;
            var changed = 0;
            for (var index = 0; index < rows.Count; index++)
            {
                var row = rows[index];
                Session previous;
                var known = baseline.TryGetValue(row.Id, out previous);
                // 未读增加优先。自发或已打开的会话可通过新近的绝对时间变化识别。
                var recent = row.Minute == minute || row.Minute == (minute + 1439) % 1440;
                if (initialized && (known
                    ? row.UnreadCount > previous.UnreadCount || (previous.Minute >= 0 && row.Minute != previous.Minute && recent)
                    : index < 3 && row.UnreadCount > 0 && recent)) changed++;
                if (known && row.Minute < 0) row.Minute = previous.Minute;
                baseline[row.Id] = row;
            }
            foreach (var key in baseline.Values.OrderByDescending(row => row.Seen).Skip(MaxSessions)
                .Select(row => row.Id).ToArray()) baseline.Remove(key);
            return changed;
        }

        private static WeChatSnapshot Result(string state, int rows, int changed)
        {
            return new WeChatSnapshot { State = state, Rows = rows, Changed = changed };
        }

        public static void SelfTest()
        {
            var monitor = new WeChatActivity();
            var now = new DateTime(2026, 11, 22, 12, 1, 10);
            var a = Parse("session_item_a", "A\nignored text\n12:00", now, false);
            var b = Parse("session_item_a", "A\n[2]\nother text\n12:01", now, false);
            var c = Parse("session_item_a", "A\n12:01", now, false);
            var d = Parse("session_item_a", "A\n12:02", now.AddMinutes(1), false);
            if (Parse("navigation", "Nav\n12:00", now, false) != null ||
                monitor.Observe(new List<Session> { a }, now) != 0 ||
                monitor.Observe(new List<Session> { b }, now) != 1 ||
                monitor.Observe(new List<Session> { c }, now) != 0 ||
                monitor.Observe(new List<Session> { d }, now.AddMinutes(1)) != 1 ||
                monitor.Observe(new List<Session> { d }, now.AddMinutes(1)) != 0)
                throw new InvalidOperationException("WeChat activity detection self-test failed");
        }
    }
}
