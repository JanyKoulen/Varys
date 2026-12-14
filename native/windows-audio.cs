// Varys's microphone and speaker on Windows, without a browser tab.
//
// stdin:  what to play, 48 kHz mono PCM16 little-endian.
// stdout: what the microphone hears, 48 kHz mono PCM16 little-endian.
// stderr: "ready" once audio runs, then anything worth logging.
//
// Arguments: --microphone NAME and --speaker NAME pick the devices whose names contain NAME;
// otherwise it uses the ones Windows has as default, and Windows moves it along when those
// change. --echo-cancelling records the default microphone through Windows' own echo canceller
// (the Voice Capture DSP), which takes what the default speaker plays out of what the microphone
// hears, and says "ready with echo cancelling"; when the canceller can't start, it says why and
// records without it.
//
// It uses the waveIn and waveOut functions and the echo canceller every Windows has, so it needs
// nothing installed: Varys builds it once with the C# compiler that comes with Windows (.NET
// Framework 4). It is written for that compiler's C# 5.
//
// Exits when stdin closes; with code 2 when the microphone or speaker can't be opened, and with
// code 3 when the echo canceller stops working, after saying why on stderr.

using System;
using System.Collections.Concurrent;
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
  /** Pieces of silence queued with Windows in Varys's pauses: 60 ms, so speech starts soon. */
  const int SilenceChunks = 3;
  /** Speech that may wait to be queued: 1 s; Varys sends it in real time, so more is dropped. */
  const int WaitingChunks = 50;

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

  [DllImport("kernel32.dll")]
  static extern uint SetErrorMode(uint mode);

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
  /** Varys's speech, 20 ms at a time, as it comes in on stdin. */
  static readonly ConcurrentQueue<byte[]> Speech = new ConcurrentQueue<byte[]>();
  static readonly byte[] Silence = new byte[ChunkBytes];
  static Stream stdout;
  /** How much of what the microphone sent was only zeros, until it sent a sound. */
  static long silent;
  static bool silenceChecked;

  static void Say(string line) {
    lock (ErrorLock) {
      Console.Error.WriteLine(line);
      Console.Error.Flush();
    }
  }

  static int Main(string[] args) {
    // A crash ends the helper without a dialog that no one would see; Varys starts it again.
    SetErrorMode(0x0001 | 0x0002);
    string microphone = null;
    string speaker = null;
    bool echoCancelling = false;
    for (int i = 0; i < args.Length; i++) {
      if (args[i] == "--echo-cancelling") echoCancelling = true;
      else if (args[i] == "--microphone" && i + 1 < args.Length) microphone = args[++i];
      else if (args[i] == "--speaker" && i + 1 < args.Length) speaker = args[++i];
    }
    stdout = Console.OpenStandardOutput();

    WaveFormat format = new WaveFormat();
    format.FormatTag = 1;
    format.Channels = 1;
    format.SamplesPerSec = Rate;
    format.BitsPerSample = 16;
    format.BlockAlign = 2;
    format.AvgBytesPerSec = Rate * 2;
    format.Size = 0;

    IntPtr player;
    int status = waveOutOpen(out player, FindSpeaker(speaker), ref format, IntPtr.Zero, IntPtr.Zero, CallbackNull);
    if (status != 0) {
      Say("could not open the speaker: " + Why(status));
      return 2;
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
    // The speaker plays all the time, silence in Varys's pauses: the echo canceller only works
    // while it does.
    Run(delegate() { Play(player, playHeaders); });
    Run(ReadSpeech);

    if (echoCancelling) {
      string why;
      IMediaObject canceller = StartEchoCancelling(out why);
      if (canceller != null) {
        Say("ready with echo cancelling");
        Say("echo cancelling stopped: " + RecordWithoutEcho(canceller));
        return 3;
      }
      Say("echo cancelling is off: " + why);
    }

    AutoResetEvent recorded = new AutoResetEvent(false);
    IntPtr recorder;
    status = waveInOpen(out recorder, FindMicrophone(microphone), ref format, recorded.SafeWaitHandle.DangerousGetHandle(), IntPtr.Zero, CallbackEvent);
    if (status != 0) {
      Say("could not open the microphone: " + Why(status) + ". Check Settings > Privacy & security > Microphone, and that one is plugged in and turned on");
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
    status = waveInStart(recorder);
    if (status != 0) {
      Say("could not start the microphone: " + Why(status));
      return 2;
    }
    Say("ready");
    Record(recorder, recordHeaders, recorded);
    return 0;
  }

  static void Run(ThreadStart work) {
    Thread thread = new Thread(work);
    thread.IsBackground = true;
    thread.Start();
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
    byte[] bytes = new byte[ChunkBytes];
    int next = 0;
    while (true) {
      recorded.WaitOne(200);
      while (IsDone(headers[next])) {
        IntPtr header = headers[next];
        int length = Marshal.ReadInt32(header, RecordedOffset);
        if (length > 0) {
          Marshal.Copy(DataOf(header), bytes, 0, length);
          Send(bytes, length);
        }
        Marshal.WriteInt32(header, RecordedOffset, 0);
        Marshal.WriteInt32(header, FlagsOffset, Marshal.ReadInt32(header, FlagsOffset) & ~(int)WhdrDone);
        waveInAddBuffer(recorder, header, HeaderSize);
        next = (next + 1) % headers.Length;
      }
    }
  }

  /** Hands what the microphone heard to Varys, and says once if it is only zeros. */
  static void Send(byte[] bytes, int length) {
    try {
      stdout.Write(bytes, 0, length);
      stdout.Flush();
    } catch (IOException) {
      // Varys has gone.
      Environment.Exit(0);
    }
    // A microphone that sends only zeros is muted, or kept from desktop apps by Windows: a real
    // one always hears some noise.
    if (silenceChecked) return;
    silent += length;
    if (HasSound(bytes, length)) {
      silenceChecked = true;
    } else if (silent >= SilenceBytes) {
      silenceChecked = true;
      Say("the microphone sends only silence: it may be muted, or Windows keeps desktop apps from it (Settings > Privacy & security > Microphone)");
    }
  }

  static bool HasSound(byte[] bytes, int length) {
    for (int i = 0; i < length; i++) {
      if (bytes[i] != 0) return true;
    }
    return false;
  }

  /** Takes Varys's speech from stdin, 20 ms at a time, until stdin closes. */
  static void ReadSpeech() {
    Stream stdin = Console.OpenStandardInput();
    byte[] chunk = new byte[ChunkBytes];
    int filled = 0;
    while (true) {
      int read;
      try {
        read = stdin.Read(chunk, filled, ChunkBytes - filled);
      } catch (IOException) {
        read = 0;
      }
      if (read <= 0) Environment.Exit(0);
      filled += read;
      if (filled < ChunkBytes) continue;
      filled = 0;
      if (Speech.Count >= WaitingChunks) continue;
      Speech.Enqueue(chunk);
      chunk = new byte[ChunkBytes];
    }
  }

  /** Plays Varys's speech as it comes, and a little silence ahead of it in its pauses. */
  static void Play(IntPtr player, IntPtr[] headers) {
    int next = 0;
    while (true) {
      int queued = 0;
      for (int i = 0; i < headers.Length; i++) {
        if (!IsDone(headers[i])) queued++;
      }
      bool speech = !Speech.IsEmpty;
      if (!IsDone(headers[next]) || (!speech && queued >= SilenceChunks)) {
        Thread.Sleep(5);
        continue;
      }
      byte[] chunk;
      if (!Speech.TryDequeue(out chunk)) chunk = Silence;
      IntPtr header = headers[next];
      Marshal.Copy(chunk, 0, DataOf(header), ChunkBytes);
      Marshal.WriteInt32(header, FlagsOffset, Marshal.ReadInt32(header, FlagsOffset) & ~(int)WhdrDone);
      int status = waveOutWrite(player, header, HeaderSize);
      if (status != 0) Say("could not play: " + Why(status));
      next = (next + 1) % headers.Length;
    }
  }

  // Windows' own echo canceller, the Voice Capture DSP, in "source mode": it records the default
  // microphone itself, takes out what the default speaker plays, and hands over 16 kHz audio,
  // which goes on at 48 kHz.

  const int EchoRate = 16000;
  const uint Incomplete = 0x01000000;
  static readonly Guid EchoProperties = new Guid("6f52c567-0360-4bd2-9617-ccbf1421c939");

  /** Starts the echo canceller and takes its first audio; null, and why, when it can't. */
  static IMediaObject StartEchoCancelling(out string why) {
    why = null;
    try {
      object dsp = Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("745057c7-f353-4f2d-a7ee-58434477730e"), true));
      IPropertyStore properties = (IPropertyStore)dsp;
      // Echo cancelling only, on one microphone, with Windows' default devices.
      Check(SetNumber(properties, 2, 0), "choosing echo cancelling");
      Check(SetNumber(properties, 4, -1), "choosing the default microphone and speaker");
      IMediaObject media = (IMediaObject)dsp;
      WaveFormat format = new WaveFormat();
      format.FormatTag = 1;
      format.Channels = 1;
      format.SamplesPerSec = EchoRate;
      format.BitsPerSample = 16;
      format.BlockAlign = 2;
      format.AvgBytesPerSec = EchoRate * 2;
      format.Size = 0;
      IntPtr block = Marshal.AllocCoTaskMem(Marshal.SizeOf(typeof(WaveFormat)));
      try {
        Marshal.StructureToPtr(format, block, false);
        DmoMediaType type = new DmoMediaType();
        type.MajorType = new Guid("73647561-0000-0010-8000-00aa00389b71");
        type.SubType = new Guid("00000001-0000-0010-8000-00aa00389b71");
        type.FixedSizeSamples = 1;
        type.SampleSize = 2;
        type.FormatType = new Guid("05589f81-c356-11ce-bf01-00aa0055595a");
        // WAVEFORMATEX's own size, without the padding C# gives the struct.
        type.FormatSize = 18;
        type.Format = block;
        Check(media.SetOutputType(0, ref type, 0), "setting its sound format");
      } finally {
        Marshal.FreeCoTaskMem(block);
      }
      Check(media.AllocateStreamingResources(), "starting it");
      return media;
    } catch (Exception error) {
      why = error.Message;
      return null;
    }
  }

  static int SetNumber(IPropertyStore properties, uint id, int value) {
    PropertyKey key = new PropertyKey();
    key.FormatId = EchoProperties;
    key.PropertyId = id;
    PropVariant number = new PropVariant();
    number.Type = 3; // VT_I4
    number.Value = new IntPtr(value);
    return properties.SetValue(ref key, ref number);
  }

  static void Check(int result, string what) {
    if (result < 0) throw new Exception(what + " failed (0x" + result.ToString("X8") + ")");
  }

  /** Hands on what the echo canceller hears, every 10 ms, until it fails; returns why. */
  static string RecordWithoutEcho(IMediaObject media) {
    MediaBuffer buffer = new MediaBuffer(EchoRate * 2);
    DmoOutputDataBuffer output = new DmoOutputDataBuffer();
    output.Buffer = Marshal.GetComInterfaceForObject(buffer, typeof(IMediaBuffer));
    byte[] bytes = new byte[buffer.Capacity * 3];
    short last = 0;
    // Its noise suppression can leave true silence in a quiet room, so zeros say nothing here.
    silenceChecked = true;
    while (true) {
      do {
        buffer.Length = 0;
        output.Status = 0;
        uint ignored;
        int result = media.ProcessOutput(0, 1, ref output, out ignored);
        if (result < 0) return "it failed (0x" + result.ToString("X8") + ")";
        int samples = buffer.Length / 2;
        // From 16 kHz to 48 kHz: two more samples on the line between each two.
        for (int i = 0; i < samples; i++) {
          short sample = Marshal.ReadInt16(buffer.Data, i * 2);
          for (int step = 1; step <= 3; step++) {
            int value = last + (sample - last) * step / 3;
            int at = (i * 3 + step - 1) * 2;
            bytes[at] = (byte)value;
            bytes[at + 1] = (byte)(value >> 8);
          }
          last = sample;
        }
        if (samples > 0) Send(bytes, samples * 6);
      } while ((output.Status & Incomplete) != 0);
      Thread.Sleep(10);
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

// The parts of the echo canceller's COM interfaces this helper uses, in their order.

[ComImport, Guid("d8ad0f58-5494-4102-97c5-ec798e59bcf4"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMediaObject {
  [PreserveSig] int GetStreamCount(out uint inputs, out uint outputs);
  [PreserveSig] int GetInputStreamInfo(uint index, out uint flags);
  [PreserveSig] int GetOutputStreamInfo(uint index, out uint flags);
  [PreserveSig] int GetInputType(uint index, uint typeIndex, IntPtr type);
  [PreserveSig] int GetOutputType(uint index, uint typeIndex, IntPtr type);
  [PreserveSig] int SetInputType(uint index, IntPtr type, uint flags);
  [PreserveSig] int SetOutputType(uint index, ref DmoMediaType type, uint flags);
  [PreserveSig] int GetInputCurrentType(uint index, IntPtr type);
  [PreserveSig] int GetOutputCurrentType(uint index, IntPtr type);
  [PreserveSig] int GetInputSizeInfo(uint index, out uint size, out uint lookahead, out uint alignment);
  [PreserveSig] int GetOutputSizeInfo(uint index, out uint size, out uint alignment);
  [PreserveSig] int GetInputMaxLatency(uint index, out long latency);
  [PreserveSig] int SetInputMaxLatency(uint index, long latency);
  [PreserveSig] int Flush();
  [PreserveSig] int Discontinuity(uint index);
  [PreserveSig] int AllocateStreamingResources();
  [PreserveSig] int FreeStreamingResources();
  [PreserveSig] int GetInputStatus(uint index, out uint flags);
  [PreserveSig] int ProcessInput(uint index, IntPtr buffer, uint flags, long timestamp, long length);
  [PreserveSig] int ProcessOutput(uint flags, uint count, ref DmoOutputDataBuffer buffers, out uint status);
  [PreserveSig] int Lock(int locked);
}

[ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IPropertyStore {
  [PreserveSig] int GetCount(out uint count);
  [PreserveSig] int GetAt(uint index, out PropertyKey key);
  [PreserveSig] int GetValue(ref PropertyKey key, out PropVariant value);
  [PreserveSig] int SetValue(ref PropertyKey key, ref PropVariant value);
  [PreserveSig] int Commit();
}

[ComImport, Guid("59eff8b9-938c-4a26-82f2-95cb84cdc837"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMediaBuffer {
  [PreserveSig] int SetLength(uint length);
  [PreserveSig] int GetMaxLength(out uint length);
  [PreserveSig] int GetBufferAndLength(IntPtr buffer, IntPtr length);
}

[StructLayout(LayoutKind.Sequential)]
public struct PropertyKey {
  public Guid FormatId;
  public uint PropertyId;
}

/** A PROPVARIANT holding a number: 16 bytes on 32-bit Windows, 24 on 64-bit, as Windows has it. */
[StructLayout(LayoutKind.Sequential)]
public struct PropVariant {
  public ushort Type;
  public ushort Reserved1;
  public ushort Reserved2;
  public ushort Reserved3;
  public IntPtr Value;
  public IntPtr Rest;
}

[StructLayout(LayoutKind.Sequential)]
public struct DmoMediaType {
  public Guid MajorType;
  public Guid SubType;
  public int FixedSizeSamples;
  public int TemporalCompression;
  public uint SampleSize;
  public Guid FormatType;
  public IntPtr Unknown;
  public uint FormatSize;
  public IntPtr Format;
}

[StructLayout(LayoutKind.Sequential)]
public struct DmoOutputDataBuffer {
  public IntPtr Buffer;
  public uint Status;
  public long Timestamp;
  public long Timelength;
}

/** The memory the echo canceller writes what it hears into. */
public sealed class MediaBuffer : IMediaBuffer {
  public readonly IntPtr Data;
  public readonly int Capacity;
  public int Length;

  public MediaBuffer(int capacity) {
    Data = Marshal.AllocHGlobal(capacity);
    Capacity = capacity;
  }

  public int SetLength(uint length) {
    if (length > Capacity) return unchecked((int)0x80070057); // E_INVALIDARG
    Length = (int)length;
    return 0;
  }

  public int GetMaxLength(out uint length) {
    length = (uint)Capacity;
    return 0;
  }

  public int GetBufferAndLength(IntPtr buffer, IntPtr length) {
    if (buffer != IntPtr.Zero) Marshal.WriteIntPtr(buffer, Data);
    if (length != IntPtr.Zero) Marshal.WriteInt32(length, Length);
    return 0;
  }
}
