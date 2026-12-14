// Varys's microphone and speaker on Windows, without a browser tab.
//
// stdin:  what to play, 48 kHz mono PCM16 little-endian.
// stdout: what the microphone hears, 48 kHz mono PCM16 little-endian.
// stderr: "ready" once audio runs, then anything worth logging.
//
// Arguments: --microphone NAME and --speaker NAME pick the devices whose names contain NAME;
// otherwise it uses the ones Windows has as default, and Windows moves it along when those
// change.
//
// It uses the waveIn and waveOut functions every Windows has, so it needs nothing installed:
// Varys builds it once with the C# compiler that comes with Windows (.NET Framework 4). It is
// written for that compiler's C# 5.
//
// Exits when stdin closes, and with code 2 when the microphone or speaker can't be opened, after
// saying why on stderr.

using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

static class VarysAudio {
  const int Rate = 48000;
  /** 20 ms of audio. */
  const int ChunkBytes = Rate / 50 * 2;
  /** Pieces of the microphone queued with Windows: 160 ms. */
  const int RecordChunks = 8;
  /** Pieces of Varys's speech that may wait to be played: 400 ms, far more than Varys sends. */
  const int PlayChunks = 20;

  const uint WaveMapper = 0xFFFFFFFF;
  const uint CallbackNull = 0;
  const uint CallbackEvent = 0x00050000;
  const uint WhdrDone = 0x00000001;
  /** How long a microphone may send nothing but zeros before it is said: 3 s. */
  const long SilenceBytes = Rate * 2 * 3;

  [StructLayout(LayoutKind.Sequential)]
  struct WaveFormat {
    public ushort FormatTag;
    public ushort Channels;
    public uint SamplesPerSec;
    public uint AvgBytesPerSec;
    public ushort BlockAlign;
    public ushort BitsPerSample;
    public ushort Size;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct WaveHeader {
    public IntPtr Data;
    public uint BufferLength;
    public uint BytesRecorded;
    public IntPtr User;
    public uint Flags;
    public uint Loops;
    public IntPtr Next;
    public IntPtr Reserved;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct WaveInCaps {
    public ushort Mid;
    public ushort Pid;
    public uint DriverVersion;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
    public string Name;
    public uint Formats;
    public ushort Channels;
    public ushort Reserved;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct WaveOutCaps {
    public ushort Mid;
    public ushort Pid;
    public uint DriverVersion;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
    public string Name;
    public uint Formats;
    public ushort Channels;
    public ushort Reserved;
    public uint Support;
  }

  [DllImport("winmm.dll")]
  static extern uint waveInGetNumDevs();
  [DllImport("winmm.dll", CharSet = CharSet.Unicode, EntryPoint = "waveInGetDevCapsW")]
  static extern int waveInGetDevCaps(UIntPtr device, ref WaveInCaps caps, uint size);
  [DllImport("winmm.dll")]
  static extern int waveInOpen(out IntPtr handle, uint device, ref WaveFormat format, IntPtr callback, IntPtr instance, uint flags);
  [DllImport("winmm.dll")]
  static extern int waveInPrepareHeader(IntPtr handle, IntPtr header, uint size);
  [DllImport("winmm.dll")]
  static extern int waveInAddBuffer(IntPtr handle, IntPtr header, uint size);
  [DllImport("winmm.dll")]
  static extern int waveInStart(IntPtr handle);

  [DllImport("winmm.dll")]
  static extern uint waveOutGetNumDevs();
  [DllImport("winmm.dll", CharSet = CharSet.Unicode, EntryPoint = "waveOutGetDevCapsW")]
  static extern int waveOutGetDevCaps(UIntPtr device, ref WaveOutCaps caps, uint size);
  [DllImport("winmm.dll")]
  static extern int waveOutOpen(out IntPtr handle, uint device, ref WaveFormat format, IntPtr callback, IntPtr instance, uint flags);
  [DllImport("winmm.dll")]
  static extern int waveOutPrepareHeader(IntPtr handle, IntPtr header, uint size);
  [DllImport("winmm.dll")]
  static extern int waveOutWrite(IntPtr handle, IntPtr header, uint size);

  static readonly uint HeaderSize = (uint)Marshal.SizeOf(typeof(WaveHeader));
  static readonly int FlagsOffset = (int)Marshal.OffsetOf(typeof(WaveHeader), "Flags");
  static readonly int RecordedOffset = (int)Marshal.OffsetOf(typeof(WaveHeader), "BytesRecorded");
  static readonly object ErrorLock = new object();

  static void Say(string line) {
    lock (ErrorLock) {
      Console.Error.WriteLine(line);
      Console.Error.Flush();
    }
  }

  static int Main(string[] args) {
    string microphone = null;
    string speaker = null;
    for (int i = 0; i + 1 < args.Length; i += 2) {
      if (args[i] == "--microphone") microphone = args[i + 1];
      else if (args[i] == "--speaker") speaker = args[i + 1];
    }

    WaveFormat format = new WaveFormat();
    format.FormatTag = 1;
    format.Channels = 1;
    format.SamplesPerSec = Rate;
    format.BitsPerSample = 16;
    format.BlockAlign = 2;
    format.AvgBytesPerSec = Rate * 2;
    format.Size = 0;

    uint input = FindMicrophone(microphone);
    uint output = FindSpeaker(speaker);

    AutoResetEvent recorded = new AutoResetEvent(false);
    IntPtr recorder;
    int status = waveInOpen(out recorder, input, ref format, recorded.SafeWaitHandle.DangerousGetHandle(), IntPtr.Zero, CallbackEvent);
    if (status != 0) {
      Say("could not open the microphone: " + Why(status) + ". Check Settings > Privacy & security > Microphone, and that one is plugged in and turned on");
      return 2;
    }
    IntPtr player;
    status = waveOutOpen(out player, output, ref format, IntPtr.Zero, IntPtr.Zero, CallbackNull);
    if (status != 0) {
      Say("could not open the speaker: " + Why(status));
      return 2;
    }

    IntPtr[] recordHeaders = new IntPtr[RecordChunks];
    for (int i = 0; i < RecordChunks; i++) {
      recordHeaders[i] = NewHeader();
      status = waveInPrepareHeader(recorder, recordHeaders[i], HeaderSize);
      if (status == 0) status = waveInAddBuffer(recorder, recordHeaders[i], HeaderSize);
      if (status != 0) {
        Say("could not record from the microphone: " + Why(status));
        return 2;
      }
    }
    IntPtr[] playHeaders = new IntPtr[PlayChunks];
    for (int i = 0; i < PlayChunks; i++) {
      playHeaders[i] = NewHeader();
      status = waveOutPrepareHeader(player, playHeaders[i], HeaderSize);
      if (status != 0) {
        Say("could not play on the speaker: " + Why(status));
        return 2;
      }
      // Free to use until it is written.
      Marshal.WriteInt32(playHeaders[i], FlagsOffset, Marshal.ReadInt32(playHeaders[i], FlagsOffset) | (int)WhdrDone);
    }

    status = waveInStart(recorder);
    if (status != 0) {
      Say("could not start the microphone: " + Why(status));
      return 2;
    }

    Thread listening = new Thread(delegate() { Record(recorder, recordHeaders, recorded); });
    listening.IsBackground = true;
    listening.Start();
    Say("ready");

    Play(player, playHeaders);
    return 0;
  }

  /** What a waveIn or waveOut error code means, in words. */
  static string Why(int status) {
    switch (status) {
      case 2: return "Windows has no such device (error 2)";
      case 3: return "its driver is turned off (error 3)";
      case 4: return "another app is using it (error 4)";
      case 6: return "it has no driver (error 6)";
      case 7: return "Windows is out of memory (error 7)";
      case 32: return "it can't take 48 kHz 16-bit sound (error 32)";
      default: return "error " + status;
    }
  }

  static IntPtr NewHeader() {
    WaveHeader header = new WaveHeader();
    header.Data = Marshal.AllocHGlobal(ChunkBytes);
    header.BufferLength = ChunkBytes;
    IntPtr pointer = Marshal.AllocHGlobal((int)HeaderSize);
    Marshal.StructureToPtr(header, pointer, false);
    return pointer;
  }

  static bool IsDone(IntPtr header) {
    return (Marshal.ReadInt32(header, FlagsOffset) & WhdrDone) != 0;
  }

  static IntPtr DataOf(IntPtr header) {
    return ((WaveHeader)Marshal.PtrToStructure(header, typeof(WaveHeader))).Data;
  }

  /** Hands on each piece the microphone fills, in order, and gives it back to be filled again. */
  static void Record(IntPtr recorder, IntPtr[] headers, AutoResetEvent recorded) {
    Stream stdout = Console.OpenStandardOutput();
    byte[] bytes = new byte[ChunkBytes];
    int next = 0;
    // A microphone that sends only zeros is muted, or kept from desktop apps by Windows: a real
    // one always hears some noise.
    long silent = 0;
    bool silenceChecked = false;
    try {
      while (true) {
        recorded.WaitOne(200);
        while (IsDone(headers[next])) {
          IntPtr header = headers[next];
          int length = Marshal.ReadInt32(header, RecordedOffset);
          if (length > 0) {
            Marshal.Copy(DataOf(header), bytes, 0, length);
            stdout.Write(bytes, 0, length);
            if (!silenceChecked) {
              silent += length;
              if (HasSound(bytes, length)) {
                silenceChecked = true;
              } else if (silent >= SilenceBytes) {
                silenceChecked = true;
                Say("the microphone sends only silence: it may be muted, or Windows keeps desktop apps from it (Settings > Privacy & security > Microphone)");
              }
            }
          }
          Marshal.WriteInt32(header, RecordedOffset, 0);
          Marshal.WriteInt32(header, FlagsOffset, Marshal.ReadInt32(header, FlagsOffset) & ~(int)WhdrDone);
          waveInAddBuffer(recorder, header, HeaderSize);
          next = (next + 1) % headers.Length;
        }
        stdout.Flush();
      }
    } catch (IOException) {
      // Varys has gone.
      Environment.Exit(0);
    }
  }

  static bool HasSound(byte[] bytes, int length) {
    for (int i = 0; i < length; i++) {
      if (bytes[i] != 0) return true;
    }
    return false;
  }

  /** Plays what comes in on stdin, 20 ms at a time, until stdin closes. */
  static void Play(IntPtr player, IntPtr[] headers) {
    Stream stdin = Console.OpenStandardInput();
    byte[] chunk = new byte[ChunkBytes];
    int filled = 0;
    int next = 0;
    while (true) {
      int read;
      try {
        read = stdin.Read(chunk, filled, ChunkBytes - filled);
      } catch (IOException) {
        read = 0;
      }
      if (read <= 0) return;
      filled += read;
      if (filled < ChunkBytes) continue;
      filled = 0;
      // Every piece is still queued when Varys sends faster than it plays; wait for one.
      while (!IsDone(headers[next])) Thread.Sleep(5);
      IntPtr header = headers[next];
      Marshal.Copy(chunk, 0, DataOf(header), ChunkBytes);
      Marshal.WriteInt32(header, FlagsOffset, Marshal.ReadInt32(header, FlagsOffset) & ~(int)WhdrDone);
      int status = waveOutWrite(player, header, HeaderSize);
      if (status != 0) Say("could not play (error " + status + ")");
      next = (next + 1) % headers.Length;
    }
  }

  static uint FindMicrophone(string name) {
    if (name == null) return WaveMapper;
    uint count = waveInGetNumDevs();
    // The device with exactly that name, as Varys picks it, else the first whose name has it.
    for (int pass = 0; pass < 2; pass++) {
      for (uint i = 0; i < count; i++) {
        WaveInCaps caps = new WaveInCaps();
        if (waveInGetDevCaps(new UIntPtr(i), ref caps, (uint)Marshal.SizeOf(typeof(WaveInCaps))) != 0) continue;
        if (caps.Name == null) continue;
        if (pass == 0 ? string.Equals(caps.Name, name, StringComparison.OrdinalIgnoreCase) : caps.Name.IndexOf(name, StringComparison.OrdinalIgnoreCase) >= 0) return i;
      }
    }
    Say("no microphone called " + name + "; using the default one");
    return WaveMapper;
  }

  static uint FindSpeaker(string name) {
    if (name == null) return WaveMapper;
    uint count = waveOutGetNumDevs();
    // The device with exactly that name, as Varys picks it, else the first whose name has it.
    for (int pass = 0; pass < 2; pass++) {
      for (uint i = 0; i < count; i++) {
        WaveOutCaps caps = new WaveOutCaps();
        if (waveOutGetDevCaps(new UIntPtr(i), ref caps, (uint)Marshal.SizeOf(typeof(WaveOutCaps))) != 0) continue;
        if (caps.Name == null) continue;
        if (pass == 0 ? string.Equals(caps.Name, name, StringComparison.OrdinalIgnoreCase) : caps.Name.IndexOf(name, StringComparison.OrdinalIgnoreCase) >= 0) return i;
      }
    }
    Say("no speaker called " + name + "; using the default one");
    return WaveMapper;
  }
}
