// Varys's eyes and hands on the Windows screen. It reads what the screen shows the user the
// moment Varys asks: the app in front and its window, how long the keyboard and mouse have been
// still, the text selected in the app in front, the text on the clipboard, and a picture of the
// screen. And it presses, scrolls and types in the app in front, the way Narrator and Voice
// Access do, through UI Automation rather than pictures of the screen.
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
// Except `serve`, which stays running for Varys's hands until stdin closes:
//   stdin:  one JSON request a line, e.g. {"id":1,"do":"elements","max":120}.
//   stdout: one JSON answer a line, with the request's id, e.g. {"id":1,"ok":true,...}, or
//           {"id":1,"ok":false,"error":"..."}.
//
//   front                       the app in front, its window and the focused field
//   elements {max}              what can be pressed, typed in or picked in the front window,
//                               numbered from 1 in the answer; the numbers are kept until the
//                               next `elements`
//   press {index}               presses element `index`: a button is pressed, a field gets the
//                               cursor, a row is chosen
//   scroll {dx, dy, index?}     scrolls by pages (most of what shows), over element `index` or
//                               the front window; dy > 0 scrolls up, dx > 0 left
//   keys {key, mods, repeat}    presses a key, e.g. "l" with ["ctrl"], or "pagedown"; mods are
//                               ctrl, alt, shift and win
//   type {text}                 types text where the cursor is
//   activate {app}              brings a running app to the front by its name
//   launch {app}                starts an app from the Start menu by its name
//   open {target}               opens a link, file or folder in the app that opens it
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
using System.Collections;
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
  [MTAThread]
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
        case "serve":
          Serve();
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
    using (Stream output = Console.OpenStandardOutput()) {
      Write(output, fields);
    }
  }

  static void Write(Stream output, Dictionary<string, object> fields) {
    byte[] bytes = new UTF8Encoding(false).GetBytes(Json.Serialize(fields) + "\n");
    output.Write(bytes, 0, bytes.Length);
    output.Flush();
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

  // Hands: requests on stdin, answers on stdout

  static void Serve() {
    StreamReader input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
    Stream output = Console.OpenStandardOutput();
    string line;
    while ((line = input.ReadLine()) != null) {
      if (line.Trim() == "") continue;
      object id = null;
      Dictionary<string, object> answer;
      try {
        Dictionary<string, object> request = Json.Deserialize<Dictionary<string, object>>(line);
        request.TryGetValue("id", out id);
        answer = Handle(request);
      } catch (Exception error) {
        answer = Failed(error.Message);
      }
      answer["id"] = id;
      Write(output, answer);
    }
  }

  static Dictionary<string, object> Handle(Dictionary<string, object> request) {
    switch (Text(request, "do")) {
      case "front": {
        Dictionary<string, object> fields = Front();
        string focused = WithTimeout(() => FocusedField(), 1000);
        if (focused != null) fields["focused"] = focused;
        return Done(fields);
      }
      case "elements":
        return Done(Elements(Math.Min(400, Math.Max(1, Whole(request, "max", 150)))));
      case "press":
        return Press(Whole(request, "index", 0));
      case "scroll":
        return Scroll(
          Fraction(request, "dx"), Fraction(request, "dy"),
          request.ContainsKey("index") ? Whole(request, "index", 0) : 0);
      case "keys":
        return Keys(Text(request, "key"), Words(request, "mods"), Whole(request, "repeat", 1));
      case "type":
        return TypeText(Text(request, "text"));
      case "activate":
        return Activate(Text(request, "app"));
      case "launch":
        return Launch(Text(request, "app"));
      case "open":
        return Open(Text(request, "target"));
      default:
        return Failed("unknown request " + Text(request, "do"));
    }
  }

  static string Text(Dictionary<string, object> request, string key) {
    object value;
    return request.TryGetValue(key, out value) && value is string ? (string)value : "";
  }

  static int Whole(Dictionary<string, object> request, string key, int fallback) {
    object value;
    if (!request.TryGetValue(key, out value) || value == null) return fallback;
    try {
      return Convert.ToInt32(value);
    } catch (Exception) {
      return fallback;
    }
  }

  static double Fraction(Dictionary<string, object> request, string key) {
    object value;
    if (!request.TryGetValue(key, out value) || value == null) return 0;
    try {
      return Convert.ToDouble(value);
    } catch (Exception) {
      return 0;
    }
  }

  static List<string> Words(Dictionary<string, object> request, string key) {
    List<string> words = new List<string>();
    object value;
    if (request.TryGetValue(key, out value) && value is IEnumerable && !(value is string)) {
      foreach (object word in (IEnumerable)value) {
        if (word is string) words.Add((string)word);
      }
    }
    return words;
  }

  static Dictionary<string, object> Done(Dictionary<string, object> fields) {
    fields["ok"] = true;
    return fields;
  }

  static Dictionary<string, object> Done(string how) {
    Dictionary<string, object> fields = new Dictionary<string, object>();
    if (how != null) fields["how"] = how;
    return Done(fields);
  }

  static Dictionary<string, object> Failed(string why) {
    Dictionary<string, object> fields = new Dictionary<string, object>();
    fields["ok"] = false;
    fields["error"] = why;
    return fields;
  }

  // Reading the front window through UI Automation

  /** Kinds a user presses, types in or picks. */
  static readonly ControlType[] Actionable = {
    ControlType.Button, ControlType.Hyperlink, ControlType.Edit, ControlType.CheckBox,
    ControlType.RadioButton, ControlType.ComboBox, ControlType.MenuItem, ControlType.TabItem,
    ControlType.ListItem, ControlType.TreeItem, ControlType.Slider, ControlType.SplitButton,
    ControlType.Spinner, ControlType.DataItem,
  };

  /** Kinds a user types in: pressing one puts the cursor there. */
  static readonly ControlType[] TypedIn = { ControlType.Edit, ControlType.ComboBox };

  /** Kinds that are rows of a list: what is in them may be pressed on its own. */
  static readonly ControlType[] Rows = {
    ControlType.ListItem, ControlType.TreeItem, ControlType.DataItem,
  };

  static bool Among(ControlType[] kinds, ControlType kind) {
    return Array.IndexOf(kinds, kind) >= 0;
  }

  /** "Button" for ControlType.Button. */
  static string KindName(ControlType kind) {
    string name = kind.ProgrammaticName;
    int dot = name.LastIndexOf('.');
    return dot >= 0 ? name.Substring(dot + 1) : name;
  }

  static string Trimmed(string text, int max) {
    if (text == null) return null;
    text = text.Trim();
    if (text == "") return null;
    return text.Length > max ? text.Substring(0, max) : text;
  }

  /** The field the cursor is in, by its name, when it is one a user types in. */
  static string FocusedField() {
    AutomationElement focused = AutomationElement.FocusedElement;
    if (focused == null || !Among(TypedIn, focused.Current.ControlType)) return null;
    return Trimmed(focused.Current.Name, 100) ?? KindName(focused.Current.ControlType);
  }

  /** What the last `elements` listed, so `press` and `scroll` can name one by its number. */
  static List<AutomationElement> listed = new List<AutomationElement>();

  static CacheRequest ElementCache() {
    CacheRequest cache = new CacheRequest();
    cache.TreeFilter = Automation.ControlViewCondition;
    cache.Add(AutomationElement.NameProperty);
    cache.Add(AutomationElement.ControlTypeProperty);
    cache.Add(AutomationElement.IsEnabledProperty);
    cache.Add(AutomationElement.HasKeyboardFocusProperty);
    cache.Add(AutomationElement.BoundingRectangleProperty);
    cache.Add(AutomationElement.IsOffscreenProperty);
    cache.Add(AutomationElement.IsPasswordProperty);
    cache.Add(ValuePattern.ValueProperty);
    cache.Add(TogglePattern.ToggleStateProperty);
    return cache;
  }

  /**
   * Lists what can be pressed, typed in or picked in the front window, as it is laid out, only
   * what is on screen, and at most `max`.
   */
  static Dictionary<string, object> Elements(int max) {
    listed = new List<AutomationElement>();
    Dictionary<string, object> fields = Front();
    string focused = WithTimeout(() => FocusedField(), 1000);
    if (focused != null) fields["focused"] = focused;
    List<Dictionary<string, object>> found = new List<Dictionary<string, object>>();
    fields["elements"] = found;
    IntPtr window = GetForegroundWindow();
    if (window == IntPtr.Zero) return fields;
    CacheRequest cache = ElementCache();
    AutomationElement root = AutomationElement.FromHandle(window).GetUpdatedCache(cache);
    TreeWalker walker = TreeWalker.ControlViewWalker;
    Stopwatch started = Stopwatch.StartNew();
    int visited = 0;
    System.Windows.Rect screen = root.Cached.BoundingRectangle;

    // Depth first, with a stack rather than recursion, so a deep page can't overflow it.
    Stack<KeyValuePair<AutomationElement, int>> next = new Stack<KeyValuePair<AutomationElement, int>>();
    next.Push(new KeyValuePair<AutomationElement, int>(root, 0));
    while (next.Count > 0 && found.Count < max && visited < 6000
        && started.ElapsedMilliseconds < 2000) {
      KeyValuePair<AutomationElement, int> top = next.Pop();
      AutomationElement element = top.Key;
      int depth = top.Value;
      visited++;
      AutomationElement.AutomationElementInformation read = element.Cached;
      System.Windows.Rect box = read.BoundingRectangle;
      // Scrolled out of view, or outside the window: so is all it holds.
      if (depth > 0 && (read.IsOffscreen || (!box.IsEmpty && !screen.IsEmpty && !box.IntersectsWith(screen)))) {
        continue;
      }
      ControlType kind = read.ControlType;
      bool descend = true;
      if (depth > 0 && Among(Actionable, kind) && !box.IsEmpty && box.Width > 1 && box.Height > 1) {
        Dictionary<string, object> item = Describe(element, read, walker, cache);
        // A row with nothing to read in it is only layout.
        if (!(Among(Rows, kind) && !item.ContainsKey("name"))) {
          found.Add(item);
          listed.Add(element);
        }
        // A button's insides are its label, not more buttons.
        descend = Among(Rows, kind);
      }
      if (!descend || depth >= 60) continue;
      List<AutomationElement> children = new List<AutomationElement>();
      for (AutomationElement child = walker.GetFirstChild(element, cache); child != null;
          child = walker.GetNextSibling(child, cache)) {
        children.Add(child);
      }
      // Pushed last first, so the first child is the next one read.
      for (int index = children.Count - 1; index >= 0; index--) {
        next.Push(new KeyValuePair<AutomationElement, int>(children[index], depth + 1));
      }
    }
    if (found.Count >= max) fields["more"] = true;
    return fields;
  }

  static Dictionary<string, object> Describe(
      AutomationElement element, AutomationElement.AutomationElementInformation read,
      TreeWalker walker, CacheRequest cache) {
    Dictionary<string, object> item = new Dictionary<string, object>();
    ControlType kind = read.ControlType;
    item["role"] = KindName(kind);
    string name = Trimmed(read.Name, 100);
    if (name == null && !Among(TypedIn, kind)) name = InnerText(element, walker, cache, 0);
    if (name != null) item["name"] = name;
    // A password field's value is never read, even as the dots it shows.
    if (!read.IsPassword) {
      object value = element.GetCachedPropertyValue(ValuePattern.ValueProperty, true);
      object toggle = element.GetCachedPropertyValue(TogglePattern.ToggleStateProperty, true);
      if (value is string && Trimmed((string)value, 80) != null) {
        item["value"] = Trimmed((string)value, 80);
      } else if (toggle is ToggleState && (ToggleState)toggle != ToggleState.Indeterminate) {
        item["value"] = (ToggleState)toggle == ToggleState.On ? "1" : "0";
      }
    }
    if (!read.IsEnabled) item["disabled"] = true;
    if (read.HasKeyboardFocus) item["focused"] = true;
    return item;
  }

  /** The words in an element without a name of its own, as a link or a row shows them. */
  static string InnerText(AutomationElement element, TreeWalker walker, CacheRequest cache, int depth) {
    if (depth >= 3) return null;
    List<string> words = new List<string>();
    int seen = 0;
    for (AutomationElement child = walker.GetFirstChild(element, cache); child != null && seen < 8;
        child = walker.GetNextSibling(child, cache)) {
      seen++;
      string said = child.Cached.ControlType == ControlType.Text
        ? Trimmed(child.Cached.Name, 100)
        : InnerText(child, walker, cache, depth + 1);
      if (said != null) words.Add(said);
      if (string.Join(" ", words).Length > 80) break;
    }
    return Trimmed(string.Join(" ", words), 100);
  }

  static AutomationElement Listed(int index) {
    return index >= 1 && index <= listed.Count ? listed[index - 1] : null;
  }

  // Acting

  /**
   * Presses the way the element itself is meant to be used, and clicks it only when it has no
   * such way.
   */
  static Dictionary<string, object> Press(int index) {
    AutomationElement target = Listed(index);
    if (target == null) return Failed("no such element");
    ControlType kind = target.Current.ControlType;
    object pattern;
    try {
      if (Among(TypedIn, kind)) {
        target.SetFocus();
        return Done("focused");
      }
      if ((Among(Rows, kind) || kind == ControlType.TabItem || kind == ControlType.RadioButton)
          && target.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern)) {
        ((SelectionItemPattern)pattern).Select();
        return Done("selected");
      }
      if (target.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) {
        InvokePattern invoke = (InvokePattern)pattern;
        // A button that opens a dialog of its own app may not answer until the dialog closes.
        WithTimeout(delegate { invoke.Invoke(); return ""; }, 1000);
        return Done("pressed");
      }
      if (target.TryGetCurrentPattern(TogglePattern.Pattern, out pattern)) {
        ((TogglePattern)pattern).Toggle();
        return Done("pressed");
      }
      if (target.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pattern)) {
        ExpandCollapsePattern menu = (ExpandCollapsePattern)pattern;
        if (menu.Current.ExpandCollapseState == ExpandCollapseState.Collapsed) menu.Expand();
        else menu.Collapse();
        return Done("pressed");
      }
    } catch (Exception) {
      // It said it could and then couldn't: a click may still do it.
    }
    System.Windows.Rect box = target.Current.BoundingRectangle;
    if (box.IsEmpty || box.Width <= 0) return Failed("it can't be pressed");
    Click((int)(box.X + box.Width / 2), (int)(box.Y + box.Height / 2));
    return Done("clicked");
  }

  [StructLayout(LayoutKind.Sequential)]
  struct MouseInput {
    public int X;
    public int Y;
    public int Data;
    public uint Flags;
    public uint Time;
    public IntPtr Extra;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct KeyboardInput {
    public ushort Key;
    public ushort Scan;
    public uint Flags;
    public uint Time;
    public IntPtr Extra;
  }

  [StructLayout(LayoutKind.Explicit)]
  struct InputData {
    [FieldOffset(0)]
    public MouseInput Mouse;
    [FieldOffset(0)]
    public KeyboardInput Keyboard;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct Input {
    public uint Type;
    public InputData Data;
  }

  const uint MouseKind = 0;
  const uint KeyboardKind = 1;
  const uint LeftDown = 0x0002;
  const uint LeftUp = 0x0004;
  const uint Wheel = 0x0800;
  const uint SideWheel = 0x1000;
  const uint ExtendedKey = 0x0001;
  const uint KeyUp = 0x0002;
  const uint Unicode = 0x0004;

  [DllImport("user32.dll", SetLastError = true)]
  static extern uint SendInput(uint count, Input[] inputs, int size);

  [DllImport("user32.dll")]
  static extern bool SetCursorPos(int x, int y);

  static void Send(List<Input> inputs) {
    if (inputs.Count == 0) return;
    SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(Input)));
  }

  static Input MouseEvent(uint flags, int data) {
    Input input = new Input();
    input.Type = MouseKind;
    input.Data.Mouse.Flags = flags;
    input.Data.Mouse.Data = data;
    return input;
  }

  static void Click(int x, int y) {
    SetCursorPos(x, y);
    Send(new List<Input> { MouseEvent(LeftDown, 0) });
    Thread.Sleep(40);
    Send(new List<Input> { MouseEvent(LeftUp, 0) });
  }

  [StructLayout(LayoutKind.Sequential)]
  struct Box {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  [DllImport("user32.dll")]
  static extern bool GetWindowRect(IntPtr window, out Box box);

  [DllImport("user32.dll")]
  static extern bool SystemParametersInfo(uint action, uint number, ref uint value, uint update);

  const uint WheelLines = 0x0068;
  const int WheelStep = 120;

  /**
   * Scrolls with the wheel over the element or the middle of the front window, where the wheel
   * takes effect: Windows scrolls what is under the pointer. A page is most of what shows, so a
   * line or two stays in view to read on from.
   */
  static Dictionary<string, object> Scroll(double pagesX, double pagesY, int index) {
    double x, y, width, height;
    AutomationElement target = Listed(index);
    if (index != 0 && target == null) return Failed("no such element");
    if (target != null) {
      System.Windows.Rect box = target.Current.BoundingRectangle;
      if (box.IsEmpty) return Failed("it isn't on screen");
      x = box.X;
      y = box.Y;
      width = box.Width;
      height = box.Height;
    } else {
      Box box;
      IntPtr window = GetForegroundWindow();
      if (window == IntPtr.Zero || !GetWindowRect(window, out box)) {
        return Failed("no window in front");
      }
      x = box.Left;
      y = box.Top;
      width = box.Right - box.Left;
      height = box.Bottom - box.Top;
    }
    SetCursorPos((int)(x + width / 2), (int)(y + height / 2));
    Thread.Sleep(20);
    uint lines = 3;
    SystemParametersInfo(WheelLines, 0, ref lines, 0);
    // A wheel step scrolls `lines` lines of about 20 pixels each, or a page where set to.
    bool byPage = lines == uint.MaxValue;
    double stepPixels = Math.Max(1, Math.Min(lines, 100)) * 20.0;
    // Up and left are a positive step on Windows' vertical wheel; its side wheel goes right.
    WheelSteps(Wheel, pagesY, height, byPage, stepPixels, 1);
    WheelSteps(SideWheel, pagesX, width, byPage, stepPixels, -1);
    return Done((string)null);
  }

  static void WheelSteps(uint flags, double pages, double extent, bool byPage, double stepPixels, int sign) {
    if (pages == 0) return;
    int steps = byPage
      ? Math.Max(1, (int)Math.Round(Math.Abs(pages)))
      : Math.Max(1, (int)Math.Round(Math.Abs(pages) * 0.8 * extent / stepPixels));
    int delta = (pages > 0 ? WheelStep : -WheelStep) * sign;
    for (int step = 0; step < Math.Min(steps, 200); step++) {
      Send(new List<Input> { MouseEvent(flags, delta) });
      Thread.Sleep(10);
    }
  }

  [DllImport("user32.dll")]
  static extern short VkKeyScanEx(char character, IntPtr layout);

  [DllImport("user32.dll")]
  static extern IntPtr GetKeyboardLayout(uint thread);

  [DllImport("user32.dll")]
  static extern uint MapVirtualKey(uint code, uint mapping);

  const ushort Shift = 0x10;
  const ushort Control = 0x11;
  const ushort Alt = 0x12;
  const ushort WindowsKey = 0x5B;
  const ushort ReturnKey = 0x0D;
  const ushort TabKey = 0x09;

  static readonly Dictionary<string, ushort> NamedKeys = new Dictionary<string, ushort> {
    { "return", 0x0D }, { "enter", 0x0D }, { "tab", 0x09 }, { "space", 0x20 },
    { "delete", 0x08 }, { "backspace", 0x08 }, { "forwarddelete", 0x2E }, { "insert", 0x2D },
    { "escape", 0x1B }, { "esc", 0x1B }, { "home", 0x24 }, { "end", 0x23 },
    { "pageup", 0x21 }, { "pagedown", 0x22 }, { "left", 0x25 }, { "up", 0x26 },
    { "right", 0x27 }, { "down", 0x28 },
  };

  /** Keys outside the main block, which Windows tells apart from the number pad's. */
  static readonly ushort[] Extended = { 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B };

  static Input KeyEvent(ushort key, bool down) {
    Input input = new Input();
    input.Type = KeyboardKind;
    input.Data.Keyboard.Key = key;
    input.Data.Keyboard.Scan = (ushort)MapVirtualKey(key, 0);
    input.Data.Keyboard.Flags = (down ? 0 : KeyUp) | (Array.IndexOf(Extended, key) >= 0 ? ExtendedKey : 0);
    return input;
  }

  static ushort Modifier(string mod) {
    switch (mod) {
      case "ctrl": return Control;
      case "alt": return Alt;
      case "shift": return Shift;
      case "win": return WindowsKey;
      default: return 0;
    }
  }

  /** The keyboard layout of the app in front, which the keys typed go to. */
  static IntPtr FrontLayout() {
    uint pid;
    return GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(), out pid));
  }

  /**
   * Presses a key, by its name or by the character it types on the keyboard layout in use, so
   * "ctrl+l" presses the key that says "l" on this keyboard, whichever language it is in.
   */
  static Dictionary<string, object> Keys(string key, List<string> mods, int times) {
    List<ushort> held = new List<ushort>();
    foreach (string mod in mods) {
      ushort code = Modifier(mod);
      if (code == 0) return Failed("unknown modifier " + mod);
      if (!held.Contains(code)) held.Add(code);
    }
    ushort pressed;
    string lower = key.ToLowerInvariant();
    int function;
    if (NamedKeys.TryGetValue(lower, out pressed)) {
      // A key by its name.
    } else if (lower.Length >= 2 && lower[0] == 'f' && int.TryParse(lower.Substring(1), out function)
        && function >= 1 && function <= 24) {
      pressed = (ushort)(0x70 + function - 1);
    } else if (key.Length == 1) {
      short found = VkKeyScanEx(key[0], FrontLayout());
      if (found == -1) return Failed("no key types " + key + " on this keyboard");
      pressed = (ushort)(found & 0xFF);
      int shifts = (found >> 8) & 0xFF;
      if ((shifts & 1) != 0 && !held.Contains(Shift)) held.Add(Shift);
      if ((shifts & 2) != 0 && !held.Contains(Control)) held.Add(Control);
      if ((shifts & 4) != 0 && !held.Contains(Alt)) held.Add(Alt);
    } else {
      return Failed("no key is called " + key);
    }
    for (int time = 0; time < Math.Max(1, Math.Min(times, 50)); time++) {
      List<Input> inputs = new List<Input>();
      foreach (ushort mod in held) inputs.Add(KeyEvent(mod, true));
      inputs.Add(KeyEvent(pressed, true));
      inputs.Add(KeyEvent(pressed, false));
      for (int index = held.Count - 1; index >= 0; index--) inputs.Add(KeyEvent(held[index], false));
      Send(inputs);
      Thread.Sleep(15);
    }
    return Done((string)null);
  }

  /** Types text as characters rather than keys, so any language and symbol types as written. */
  static Dictionary<string, object> TypeText(string words) {
    List<Input> inputs = new List<Input>();
    foreach (char character in words) {
      if (character == '\r') continue;
      if (character == '\n' || character == '\t') {
        ushort key = character == '\n' ? ReturnKey : TabKey;
        inputs.Add(KeyEvent(key, true));
        inputs.Add(KeyEvent(key, false));
      } else {
        foreach (bool down in new bool[] { true, false }) {
          Input input = new Input();
          input.Type = KeyboardKind;
          input.Data.Keyboard.Scan = character;
          input.Data.Keyboard.Flags = Unicode | (down ? 0 : KeyUp);
          inputs.Add(input);
        }
      }
      // A few characters at a time, never splitting one made of two halves.
      if (inputs.Count >= 32 && !char.IsHighSurrogate(character)) {
        Send(inputs);
        inputs.Clear();
        Thread.Sleep(8);
      }
    }
    Send(inputs);
    return Done((string)null);
  }

  [DllImport("user32.dll")]
  static extern bool SetForegroundWindow(IntPtr window);

  [DllImport("user32.dll")]
  static extern bool BringWindowToTop(IntPtr window);

  [DllImport("user32.dll")]
  static extern bool IsIconic(IntPtr window);

  [DllImport("user32.dll")]
  static extern bool ShowWindow(IntPtr window, int how);

  [DllImport("user32.dll")]
  static extern bool AttachThreadInput(uint thread, uint to, bool attach);

  [DllImport("kernel32.dll")]
  static extern uint GetCurrentThreadId();

  const int Restore = 9;

  /** How well a name fits what the user said: the same, starting with it, or holding it. */
  static int Fit(string name, string wanted) {
    if (string.IsNullOrEmpty(name)) return 0;
    name = name.ToLowerInvariant();
    if (name == wanted) return 3;
    if (name.StartsWith(wanted)) return 2;
    return name.Contains(wanted) ? 1 : 0;
  }

  /**
   * A running app's window, found by its name the way a person says it: "notepad", "chrome"
   * for Google Chrome. The top window of the best fit, as the user last left it.
   */
  static IntPtr RunningApp(string wanted, out string app) {
    wanted = wanted.Trim().ToLowerInvariant();
    IntPtr best = IntPtr.Zero;
    int bestFit = 0;
    string bestName = null;
    // Top to bottom, so the first of equal fits is the one in front of the others.
    EnumWindows(delegate(IntPtr window, IntPtr data) {
      if (!AppWindow(window)) return true;
      uint pid = AppPid(window);
      string name = AppName(pid);
      string path = ProcessPath(pid);
      string file = path == null ? null : Path.GetFileNameWithoutExtension(path);
      int fit = Math.Max(Fit(name, wanted), Fit(file, wanted));
      if (fit > bestFit) {
        best = window;
        bestFit = fit;
        bestName = name ?? file;
      }
      return bestFit < 3;
    }, IntPtr.Zero);
    app = bestName;
    return best;
  }

  /** Brings a running app to the front. */
  static Dictionary<string, object> Activate(string wanted) {
    string app;
    IntPtr window = RunningApp(wanted, out app);
    if (window == IntPtr.Zero) return Failed("not running");
    if (IsIconic(window)) ShowWindow(window, Restore);
    // Windows lets a program bring another forward when it shares the input of the one in front.
    uint pid;
    uint front = GetWindowThreadProcessId(GetForegroundWindow(), out pid);
    uint ours = GetCurrentThreadId();
    bool attached = front != 0 && front != ours && AttachThreadInput(ours, front, true);
    BringWindowToTop(window);
    SetForegroundWindow(window);
    if (attached) AttachThreadInput(ours, front, false);
    if (GetForegroundWindow() != window) {
      // Or right after a key of its own: Alt, which does nothing by itself.
      Send(new List<Input> { KeyEvent(Alt, true), KeyEvent(Alt, false) });
      SetForegroundWindow(window);
    }
    Dictionary<string, object> fields = new Dictionary<string, object>();
    fields["app"] = app ?? wanted;
    return Done(fields);
  }

  /** Starts an app from the Start menu's list of apps, by its name there. */
  static Dictionary<string, object> Launch(string wanted) {
    string[] found = null;
    Exception failed = null;
    // The shell's objects live on a thread of their own kind.
    Thread thread = new Thread(delegate() {
      try {
        found = StartMenuApp(wanted.Trim().ToLowerInvariant());
      } catch (Exception error) {
        failed = error;
      }
    });
    thread.SetApartmentState(ApartmentState.STA);
    thread.Start();
    if (!thread.Join(10000)) return Failed("the Start menu didn't answer in time");
    if (failed != null) return Failed(failed.Message);
    if (found == null) return Failed("there is no app called " + wanted);
    Process.Start("explorer.exe", "shell:AppsFolder\\" + found[1]);
    Dictionary<string, object> fields = new Dictionary<string, object>();
    fields["app"] = found[0];
    return Done(fields);
  }

  /** The best fit's name and id among the Start menu's apps, or null. */
  static string[] StartMenuApp(string wanted) {
    dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("Shell.Application"));
    string[] best = null;
    int bestFit = 0;
    foreach (dynamic item in shell.NameSpace("shell:AppsFolder").Items()) {
      string name = item.Name;
      int fit = Fit(name, wanted);
      if (fit > bestFit) {
        best = new string[] { name, (string)item.Path };
        bestFit = fit;
      }
    }
    return best;
  }

  /** Opens a link, file or folder the way double-clicking it would. */
  static Dictionary<string, object> Open(string target) {
    ProcessStartInfo start = new ProcessStartInfo(target);
    start.UseShellExecute = true;
    Process.Start(start);
    return Done((string)null);
  }
}
