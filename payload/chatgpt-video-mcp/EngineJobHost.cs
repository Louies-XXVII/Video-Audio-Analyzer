using System;
using System.Runtime.InteropServices;
using System.Text;

// The only open job handle belongs to this supervisor. Even forced termination closes it.
internal static class EngineJobHost {
    const uint CreateNoWindow = 0x08000000;
    const uint ExtendedStartupInfoPresent = 0x00080000;
    const uint JobObjectLimitKillOnJobClose = 0x00002000;
    const int JobObjectExtendedLimitInformation = 9;
    const int StartfUseStdHandles = 0x00000100;
    static readonly IntPtr JobList = new IntPtr(0x0002000d);

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimit {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Limits {
        public BasicLimit Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Startup {
        public int Size;
        public string Reserved, Desktop, Title;
        public int X, Y, Width, Height, Columns, Rows, Fill, Flags;
        public short Show, ReservedBytes;
        public IntPtr ReservedPointer, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Child { public IntPtr Process, Thread; public uint ProcessId, ThreadId; }
    [StructLayout(LayoutKind.Sequential)]
    struct StartupEx { public Startup Info; public IntPtr Attributes; }
    [DllImport("kernel32", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32")] static extern bool SetInformationJobObject(IntPtr job, int type, ref Limits data, int size);
    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcess(string app, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes,
        bool inheritHandles, uint flags, IntPtr environment, string directory, ref Startup startup, out Child child);
    [DllImport("kernel32", EntryPoint = "CreateProcessW", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern bool CreateProcessWithAttributes(string app, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes,
        bool inheritHandles, uint flags, IntPtr environment, string directory, ref StartupEx startup, out Child child);
    [DllImport("kernel32")] static extern bool InitializeProcThreadAttributeList(IntPtr attributes, int count, int flags, ref IntPtr size);
    [DllImport("kernel32")] static extern bool UpdateProcThreadAttribute(IntPtr attributes, uint flags, IntPtr key, IntPtr value,
        IntPtr size, IntPtr previous, IntPtr previousSize);
    [DllImport("kernel32")] static extern void DeleteProcThreadAttributeList(IntPtr attributes);
    [DllImport("kernel32")] static extern IntPtr GetStdHandle(int id);
    [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32")] static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);

    // CommandLineToArgvW quoting, including trailing backslashes and embedded quotes.
    static string Quote(string value) {
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char ch in value) {
            if (ch == '\\') { slashes++; continue; }
            result.Append('\\', ch == '"' ? slashes * 2 + 1 : slashes);
            result.Append(ch);
            slashes = 0;
        }
        return result.Append('\\', slashes * 2).Append('"').ToString();
    }

    // Assignment during CreateProcess leaves no running or suspended child outside the job.
    static bool StartInJob(string executable, string command, Startup startup, IntPtr job, out Child child) {
        child = new Child();
        if (job == IntPtr.Zero) return false;
        var limits = new Limits { Basic = new BasicLimit { Flags = JobObjectLimitKillOnJobClose } };
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(typeof(Limits)))) return false;

        var size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
        if (size == IntPtr.Zero) return false;
        var attributes = Marshal.AllocHGlobal(size);
        var jobBuffer = IntPtr.Zero;
        bool initialized = false;
        try {
            initialized = InitializeProcThreadAttributeList(attributes, 1, 0, ref size);
            if (!initialized) return false;
            jobBuffer = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobBuffer, job);
            if (!UpdateProcThreadAttribute(attributes, 0, JobList, jobBuffer, new IntPtr(IntPtr.Size),
                    IntPtr.Zero, IntPtr.Zero)) return false;
            startup.Size = Marshal.SizeOf(typeof(StartupEx));
            var extended = new StartupEx { Info = startup, Attributes = attributes };
            return CreateProcessWithAttributes(executable, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, true,
                CreateNoWindow | ExtendedStartupInfoPresent, IntPtr.Zero, null, ref extended, out child);
        } finally {
            if (initialized) DeleteProcThreadAttributeList(attributes);
            if (jobBuffer != IntPtr.Zero) Marshal.FreeHGlobal(jobBuffer);
            Marshal.FreeHGlobal(attributes);
        }
    }

    static int Main(string[] args) {
        if (args.Length == 0) return 2;
        var command = String.Join(" ", Array.ConvertAll(args, Quote));
        var startup = new Startup { Size = Marshal.SizeOf(typeof(Startup)), Flags = StartfUseStdHandles,
            Input = GetStdHandle(-10), Output = GetStdHandle(-11), Error = GetStdHandle(-12) };
        var job = CreateJobObject(IntPtr.Zero, null);
        var child = new Child();
        try {
            // Hosts that disallow nested jobs still have the ordinary taskkill tree fallback.
            if (!StartInJob(args[0], command, startup, job, out child) &&
                !CreateProcess(args[0], new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, true, CreateNoWindow,
                    IntPtr.Zero, null, ref startup, out child)) return 1;
            WaitForSingleObject(child.Process, UInt32.MaxValue);
            int code;
            return GetExitCodeProcess(child.Process, out code) ? code : 1;
        } finally {
            if (job != IntPtr.Zero) CloseHandle(job);
            if (child.Thread != IntPtr.Zero) CloseHandle(child.Thread);
            if (child.Process != IntPtr.Zero) CloseHandle(child.Process);
        }
    }
}
