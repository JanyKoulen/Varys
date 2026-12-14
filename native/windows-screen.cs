// What the Windows screen shows the user, read the moment Varys asks: the app in front and its
// window, how long the keyboard and mouse have been still, the text selected in the app in front,
// the text on the clipboard, and a picture of the screen.
//
// Each run answers one question and exits:
//   idle                     {"idleMs": n}: since the keyboard or mouse was last used
//   front                    {"app": "...", "window": "..."}: the app in front and its window
//   windows                  {"front": pid, "apps": [pid, ...], "parents": [[pid, ppid], ...]}:
//                            the app in front, every process with a window of its own, and each
//                            process's parent, for whether a process runs in the app in front
//   focus MAX                the app in front, its window, the selected text and the clipboard's,
//                            each cut at MAX characters, as {"app", "window", "selection",
//                            "selectionLength", "clipboard", "clipboardLength",
//                            "clipboardChanges", "clipboardTypes"}
//   capture SIDE QUALITY     the main screen as a JPEG on stdout, at most SIDE pixels on its
//                            long side
//
// stdout: the answer, as one line of JSON in UTF-8 (capture: the picture's bytes).
// stderr: why it failed, with exit code 1.
//
// The selected text is read through UI Automation, the way Narrator reads it, and never from a
// password field. The clipboard is never read when a password manager put what is on it, which
// it marks the way Windows' clipboard history honours.
//
// It uses only what every Windows has, so it needs nothing installed: Varys builds it once with
// the C# compiler that comes with Windows (.NET Framework 4). It is written for that compiler's
// C# 5.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Automation.Text;

static class VarysScreen {
  [STAThread]
  static int Main(string[] args) {
    // Pixels as the screen has them, not as a scaled display shows them to older programs.
    SetProcessDPIAware();
    string command = args.Length > 0 ? args[0] : "";
    try {
      switch (command) {
        case "idle":
          Print(Idle());
          return 0;
        case "front":
          Print(Front());
          return 0;
        case "windows":
          Print(Windows());
          return 0;
        case "focus":
          Print(Focus(Number(args, 1, 4000)));
          return 0;
        case "capture":
          Capture(Number(args, 1, 1600), Number(args, 2, 60));
          return 0;
        default:
          Console.Error.WriteLine("unknown command " + command);
          return 1;
      }
    } catch (Exception error) {
      Console.Error.WriteLine(error.Message);
      return 1;
    }
  }

  static int Number(string[] args, int index, int fallback) {
    int value;
    return args.Length > index && int.TryParse(args[index], out value) && value > 0
      ? value
      : fallback;
  }

  static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

  static void Print(Dictionary<string, object> fields) {
    byte[] bytes = new UTF8Encoding(false).GetBytes(Json.Serialize(fields) + "\n");
    using (Stream output = Console.OpenStandardOutput()) {
      output.Write(bytes, 0, bytes.Length);
    }
  }

  // The keyboard and mouse

  [StructLayout(LayoutKind.Sequential)]
  struct LastInput {
    public uint Size;
    public uint Time;
  }

  [DllImport("user32.dll")]
  static extern bool GetLastInputInfo(ref LastInput info);

  static Dictionary<string, object> Idle() {
    LastInput info = new LastInput();
    info.Size = (uint)Marshal.SizeOf(typeof(LastInput));
    if (!GetLastInputInfo(ref info)) throw new Exception("Windows didn't say when input came");
    // Both count milliseconds since Windows started, and wrap together every 49 days.
    uint idle = unchecked((uint)Environment.TickCount - info.Time);
    Dictionary<string, object> fields = new Dictionary<string, object>();
    fields["idleMs"] = (long)idle;
    return fields;
  }

  // Windows and the apps they belong to

  delegate bool EachWindow(IntPtr window, IntPtr data);

  [DllImport("user32.dll")]
  static extern bool SetProcessDPIAware();

  [DllImport("user32.dll")]
  static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern int GetWindowText(IntPtr window, StringBuilder text, int max);

  [DllImport("user32.dll")]
  static extern int GetWindowTextLength(IntPtr window);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern int GetClassName(IntPtr window, StringBuilder name, int max);

  [DllImport("user32.dll")]
  static extern bool IsWindowVisible(IntPtr window);

  [DllImport("user32.dll")]
  static extern IntPtr GetWindow(IntPtr window, uint relation);

  [DllImport("user32.dll")]
  static extern bool EnumWindows(EachWindow each, IntPtr data);

  [DllImport("user32.dll")]
  static extern bool EnumChildWindows(IntPtr parent, EachWindow each, IntPtr data);

  [DllImport("kernel32.dll")]
  static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern bool QueryFullProcessImageName(
    IntPtr process, uint flags, StringBuilder path, ref uint size);

  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr handle);

  const uint QueryLimitedInformation = 0x1000;
  const uint Owner = 4;

  static string WindowTitle(IntPtr window) {
    int length = GetWindowTextLength(window);
    if (length <= 0) return null;
    StringBuilder title = new StringBuilder(length + 1);
    GetWindowText(window, title, title.Capacity);
    return title.ToString();
  }

  static string WindowClass(IntPtr window) {
    StringBuilder name = new StringBuilder(256);
    return GetClassName(window, name, name.Capacity) > 0 ? name.ToString() : "";
  }

  static uint WindowPid(IntPtr window) {
    uint pid;
    GetWindowThreadProcessId(window, out pid);
    return pid;
  }

  static string ProcessPath(uint pid) {
    IntPtr process = OpenProcess(QueryLimitedInformation, false, pid);
    if (process == IntPtr.Zero) return null;
    try {
      StringBuilder path = new StringBuilder(1024);
      uint size = (uint)path.Capacity;
      return QueryFullProcessImageName(process, 0, path, ref size) ? path.ToString() : null;
    } finally {
      CloseHandle(process);
    }
  }

  /**
   * The process a window shows. A Store app's window belongs to the frame Windows draws around
   * it (ApplicationFrameHost), and the app itself is the process of the window inside. A console
   * window belongs to the console host, which the shell it shows started.
   */
  static uint AppPid(IntPtr window) {
    uint pid = WindowPid(window);
    string path = ProcessPath(pid);
    if (path == null) return pid;
    string file = Path.GetFileName(path).ToLowerInvariant();
    if (file == "conhost.exe" || file == "openconsole.exe") {
      uint parent;
      return Parents().TryGetValue(pid, out parent) && parent != 0 ? parent : pid;
    }
    if (file != "applicationframehost.exe") return pid;
    uint inside = pid;
    EnumChildWindows(window, delegate(IntPtr child, IntPtr data) {
      uint childPid = WindowPid(child);
      if (childPid != pid && WindowClass(child) == "Windows.UI.Core.CoreWindow") {
        inside = childPid;
        return false;
      }
      return true;
    }, IntPtr.Zero);
    return inside;
  }

  /** The app's name as the user knows it: "Google Chrome", "Notepad". */
  static string AppName(uint pid) {
    string path = ProcessPath(pid);
    if (path != null) {
      try {
        string described = FileVersionInfo.GetVersionInfo(path).FileDescription;
        if (!string.IsNullOrWhiteSpace(described)) return described.Trim();
      } catch (Exception) {
        // Its file says nothing: its name does.
      }
      return Path.GetFileNameWithoutExtension(path);
    }
    try {
      return Process.GetProcessById((int)pid).ProcessName;
    } catch (Exception) {
      return null;
    }
  }

  static Dictionary<string, object> Front() {
    Dictionary<string, object> fields = new Dictionary<string, object>();
    IntPtr window = GetForegroundWindow();
    if (window == IntPtr.Zero) return fields;
    string app = AppName(AppPid(window));
    if (app != null) fields["app"] = app;
    string title = WindowTitle(window);
    if (title != null) fields["window"] = title;
    return fields;
  }

  /** A window the user sees as an app's own: shown, with a title, and not a dialog of another. */
  static bool AppWindow(IntPtr window) {
    return IsWindowVisible(window) && GetWindow(window, Owner) == IntPtr.Zero
      && GetWindowTextLength(window) > 0;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct ProcessEntry {
    public uint Size;
    public uint Usage;
    public uint Pid;
    public IntPtr Heap;
    public uint Module;
    public uint Threads;
    public uint ParentPid;
    public int Priority;
    public uint Flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
    public string File;
  }

  [DllImport("kernel32.dll")]
  static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32FirstW")]
  static extern bool Process32First(IntPtr snapshot, ref ProcessEntry entry);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32NextW")]
  static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry entry);

  const uint SnapProcesses = 2;

  static Dictionary<uint, uint> parents;

  /** Each running process's parent, read once a run. */
  static Dictionary<uint, uint> Parents() {
    if (parents != null) return parents;
    parents = new Dictionary<uint, uint>();
    IntPtr snapshot = CreateToolhelp32Snapshot(SnapProcesses, 0);
    if (snapshot == new IntPtr(-1)) return parents;
    try {
      ProcessEntry entry = new ProcessEntry();
      entry.Size = (uint)Marshal.SizeOf(typeof(ProcessEntry));
      for (bool more = Process32First(snapshot, ref entry); more;
          more = Process32Next(snapshot, ref entry)) {
        parents[entry.Pid] = entry.ParentPid;
      }
    } finally {
      CloseHandle(snapshot);
    }
    return parents;
  }

  static Dictionary<string, object> Windows() {
    Dictionary<string, object> fields = new Dictionary<string, object>();
    IntPtr front = GetForegroundWindow();
    if (front != IntPtr.Zero) fields["front"] = (long)AppPid(front);
    HashSet<long> apps = new HashSet<long>();
    EnumWindows(delegate(IntPtr window, IntPtr data) {
      if (AppWindow(window)) apps.Add(AppPid(window));
      return true;
    }, IntPtr.Zero);
    fields["apps"] = new List<long>(apps);
    List<long[]> table = new List<long[]>();
    foreach (KeyValuePair<uint, uint> each in Parents()) {
      table.Add(new long[] { each.Key, each.Value });
    }
    fields["parents"] = table;
    return fields;
  }

  // What is selected, and what is on the clipboard

  static Dictionary<string, object> Focus(int max) {
    Dictionary<string, object> fields = Front();
    string[] selected = WithTimeout(() => Selection(), 1000);
    if (selected != null) Cut(fields, "selection", selected[0], max);
    Clipboard(fields, max);
    return fields;
  }

  static void Cut(Dictionary<string, object> fields, string key, string text, int max) {
    if (string.IsNullOrEmpty(text)) return;
    fields[key] = text.Length > max ? text.Substring(0, max) : text;
    fields[key + "Length"] = text.Length;
  }

  /** What `read` gives, or null when it fails or an app takes too long to answer. */
  static T WithTimeout<T>(Func<T> read, int ms) where T : class {
    T result = null;
    Thread thread = new Thread(delegate() {
      try {
        result = read();
      } catch (Exception) {
        // An app that can't say what is selected has nothing selected, as far as Varys knows.
      }
    });
    thread.IsBackground = true;
    // UI Automation answers a program that isn't waiting on a window of its own.
    thread.SetApartmentState(ApartmentState.MTA);
    thread.Start();
    return thread.Join(ms) ? result : null;
  }

  /** The text selected where the cursor is, never a password field's. */
  static string[] Selection() {
    AutomationElement focused = AutomationElement.FocusedElement;
    if (focused == null) return null;
    if ((bool)focused.GetCurrentPropertyValue(AutomationElement.IsPasswordProperty)) return null;
    object pattern;
    if (!focused.TryGetCurrentPattern(TextPattern.Pattern, out pattern)) return null;
    StringBuilder text = new StringBuilder();
    foreach (TextPatternRange range in ((TextPattern)pattern).GetSelection()) {
      if (text.Length > 0) text.Append('\n');
      // Enough to tell how long a long selection is, without reading a whole book.
      text.Append(range.GetText(100000));
    }
    return new string[] { text.ToString() };
  }

  [DllImport("user32.dll")]
  static extern bool OpenClipboard(IntPtr owner);

  [DllImport("user32.dll")]
  static extern bool CloseClipboard();

  [DllImport("user32.dll")]
  static extern uint EnumClipboardFormats(uint format);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern int GetClipboardFormatName(uint format, StringBuilder name, int max);

  [DllImport("user32.dll")]
  static extern IntPtr GetClipboardData(uint format);

  [DllImport("user32.dll")]
  static extern uint GetClipboardSequenceNumber();

  [DllImport("kernel32.dll")]
  static extern IntPtr GlobalLock(IntPtr memory);

  [DllImport("kernel32.dll")]
  static extern bool GlobalUnlock(IntPtr memory);

  const uint UnicodeText = 13;

  /**
   * Formats a password manager adds to what it copies, so that clipboard history and other
   * programs that watch the clipboard skip it (learn.microsoft.com, "Clipboard Formats").
   */
  static readonly string[] Hidden = {
    "ExcludeClipboardContentFromMonitorProcessing", "Clipboard Viewer Ignore",
  };

  static void Clipboard(Dictionary<string, object> fields, int max) {
    fields["clipboardChanges"] = (long)GetClipboardSequenceNumber();
    // Another program may hold the clipboard for a moment.
    bool open = false;
    for (int attempt = 0; attempt < 5 && !open; attempt++) {
      open = OpenClipboard(IntPtr.Zero);
      if (!open) Thread.Sleep(20);
    }
    if (!open) return;
    try {
      List<string> types = new List<string>();
      bool hidden = false;
      bool text = false;
      for (uint format = EnumClipboardFormats(0); format != 0; format = EnumClipboardFormats(format)) {
        if (format == UnicodeText) text = true;
        StringBuilder name = new StringBuilder(256);
        // Windows' own formats have no name.
        if (GetClipboardFormatName(format, name, name.Capacity) <= 0) continue;
        string type = name.ToString();
        types.Add(type);
        if (Array.IndexOf(Hidden, type) >= 0) hidden = true;
        // Kept out of clipboard history: a zero here.
        if (type == "CanIncludeInClipboardHistory" && ReadNumber(format) == 0) hidden = true;
      }
      fields["clipboardTypes"] = types;
      if (!hidden && text) Cut(fields, "clipboard", ReadText(UnicodeText), max);
    } finally {
      CloseClipboard();
    }
  }

  static int ReadNumber(uint format) {
    IntPtr memory = GetClipboardData(format);
    if (memory == IntPtr.Zero) return -1;
    IntPtr data = GlobalLock(memory);
    if (data == IntPtr.Zero) return -1;
    try {
      return Marshal.ReadInt32(data);
    } finally {
      GlobalUnlock(memory);
    }
  }

  static string ReadText(uint format) {
    IntPtr memory = GetClipboardData(format);
    if (memory == IntPtr.Zero) return null;
    IntPtr data = GlobalLock(memory);
    if (data == IntPtr.Zero) return null;
    try {
      return Marshal.PtrToStringUni(data);
    } finally {
      GlobalUnlock(memory);
    }
  }

  // A picture of the screen

  [DllImport("user32.dll")]
  static extern int GetSystemMetrics(int index);

  const int ScreenWidth = 0;
  const int ScreenHeight = 1;

  /** The main screen, shrunk to `side` pixels on its long side at most, as a JPEG on stdout. */
  static void Capture(int side, int quality) {
    int width = GetSystemMetrics(ScreenWidth);
    int height = GetSystemMetrics(ScreenHeight);
    if (width <= 0 || height <= 0) throw new Exception("there is no screen");
    double scale = Math.Min(1.0, (double)side / Math.Max(width, height));
    int outWidth = Math.Max(1, (int)Math.Round(width * scale));
    int outHeight = Math.Max(1, (int)Math.Round(height * scale));
    using (Bitmap screen = new Bitmap(width, height, PixelFormat.Format24bppRgb))
    using (Bitmap picture = new Bitmap(outWidth, outHeight, PixelFormat.Format24bppRgb)) {
      using (Graphics drawing = Graphics.FromImage(screen)) {
        drawing.CopyFromScreen(0, 0, 0, 0, new Size(width, height), CopyPixelOperation.SourceCopy);
      }
      using (Graphics drawing = Graphics.FromImage(picture)) {
        drawing.InterpolationMode = InterpolationMode.HighQualityBicubic;
        drawing.DrawImage(screen, 0, 0, outWidth, outHeight);
      }
      EncoderParameters options = new EncoderParameters(1);
      options.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
      using (MemoryStream jpeg = new MemoryStream()) {
        picture.Save(jpeg, JpegCodec(), options);
        using (Stream output = Console.OpenStandardOutput()) {
          jpeg.WriteTo(output);
        }
      }
    }
  }

  static ImageCodecInfo JpegCodec() {
    foreach (ImageCodecInfo codec in ImageCodecInfo.GetImageEncoders()) {
      if (codec.MimeType == "image/jpeg") return codec;
    }
    throw new Exception("Windows has no JPEG encoder");
  }
}
