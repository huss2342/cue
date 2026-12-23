using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

public static class CueWindowsLoopback
{
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    private class DeviceEnumerator { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDeviceEnumerator
    {
        void EnumAudioEndpoints();
        void GetDefaultAudioEndpoint(int dataFlow, int role, out IDevice device);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDevice
    {
        void Activate(ref Guid iid, uint context, IntPtr parameters, [MarshalAs(UnmanagedType.IUnknown)] out object instance);
    }

    // Unused entries preserve the order of the native COM vtable.
    [ComImport, Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioClient
    {
        void Initialize(int shareMode, uint flags, long duration, long period, ref WaveFormat format, IntPtr session);
        void GetBufferSize();
        void GetStreamLatency();
        void GetCurrentPadding();
        void IsFormatSupported();
        void GetMixFormat();
        void GetDevicePeriod();
        void Start();
        void Stop();
        void Reset();
        void SetEventHandle();
        void GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object instance);
    }

    [ComImport, Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ICaptureClient
    {
        void GetBuffer(out IntPtr data, out uint frames, out uint flags, IntPtr devicePosition, IntPtr timestamp);
        void ReleaseBuffer(uint frames);
        void GetNextPacketSize(out uint frames);
    }

    [StructLayout(LayoutKind.Sequential, Pack = 2)]
    private struct WaveFormat
    {
        public ushort Tag;
        public ushort Channels;
        public uint SampleRate;
        public uint BytesPerSecond;
        public ushort BlockAlign;
        public ushort BitsPerSample;
        public ushort ExtraSize;
    }

    private const uint Loopback = 0x00020000;
    private const uint AutoConvertPcm = 0x80000000;
    private const uint DefaultSrcQuality = 0x08000000;
    private const uint Silent = 0x2;
    private const int SampleRate = 16000;
    private const int BytesPerSample = 2;

    public static void Run()
    {
        var enumerator = (IDeviceEnumerator)new DeviceEnumerator();
        IDevice device;
        enumerator.GetDefaultAudioEndpoint(0, 1, out device); // Render endpoint, multimedia role.
        var audioClientId = typeof(IAudioClient).GUID;
        object instance;
        device.Activate(ref audioClientId, 23, IntPtr.Zero, out instance); // CLSCTX_ALL
        var audio = (IAudioClient)instance;
        var format = new WaveFormat {
            Tag = 1, Channels = 1, SampleRate = SampleRate, BytesPerSecond = SampleRate * BytesPerSample,
            BlockAlign = BytesPerSample, BitsPerSample = 16
        };
        audio.Initialize(0, Loopback | AutoConvertPcm | DefaultSrcQuality, 0, 0, ref format, IntPtr.Zero);
        var captureClientId = typeof(ICaptureClient).GUID;
        audio.GetService(ref captureClientId, out instance);
        var capture = (ICaptureClient)instance;

        using (var output = Console.OpenStandardOutput())
        {
            audio.Start();
            try { CopyAudio(capture, output); }
            finally { audio.Stop(); }
        }
    }

    private static void CopyAudio(ICaptureClient capture, Stream output)
    {
        const int idleMilliseconds = 100;
        var silence = new byte[SampleRate * BytesPerSample * idleMilliseconds / 1000];
        var packet = new byte[silence.Length];
        var idle = Stopwatch.StartNew();
        while (true)
        {
            uint frames;
            capture.GetNextPacketSize(out frames);
            while (frames > 0)
            {
                IntPtr data;
                uint flags;
                capture.GetBuffer(out data, out frames, out flags, IntPtr.Zero, IntPtr.Zero);
                int bytes = checked((int)frames * BytesPerSample);
                try
                {
                    if (packet.Length < bytes) packet = new byte[bytes];
                    if ((flags & Silent) != 0) Array.Clear(packet, 0, bytes);
                    else Marshal.Copy(data, packet, 0, bytes);
                }
                finally { capture.ReleaseBuffer(frames); }
                output.Write(packet, 0, bytes);
                idle.Restart();
                capture.GetNextPacketSize(out frames);
            }
            // Some endpoints stop producing packets when no app is playing.
            if (idle.ElapsedMilliseconds >= idleMilliseconds)
            {
                output.Write(silence, 0, silence.Length);
                idle.Restart();
            }
            Thread.Sleep(10);
        }
    }
}
