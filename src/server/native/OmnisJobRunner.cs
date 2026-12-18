using System;
using System.ComponentModel;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

// A tiny Windows process owner. No shell, no environment/request logging.
// The root cannot execute before it belongs to our non-breakaway Job Object.
internal static class OmnisJobRunner
{
    private const uint CreateSuspended = 0x00000004;
    private const uint CreateNoWindow = 0x08000000;
    private const uint StartUseStdHandles = 0x00000100;
    private const uint JobKillOnClose = 0x00002000;
    private const uint Synchronize = 0x00100000;
    private const uint Infinite = 0xffffffff;
    private const uint WaitFailed = 0xffffffff;

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters { public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; }
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        public BasicLimits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting
    {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo
    {
        public int Size;
        public string Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XCount, YCount, Fill, Flags;
        public ushort ShowWindow, ReservedBytes;
        public IntPtr ReservedPointer, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo { public IntPtr Process, Thread; public uint ProcessId, ThreadId; }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out Accounting accounting, uint size, IntPtr returnedLength);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInfo info);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool all, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int kind);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    // Inverse of CommandLineToArgvW / the Windows CRT argv quoting convention.
    private static string Quote(string value)
    {
        StringBuilder result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char current in value)
        {
            if (current == '\\') { slashes++; continue; }
            if (current == '"') { result.Append('\\', slashes * 2 + 1); result.Append('"'); }
            else { result.Append('\\', slashes); result.Append(current); }
            slashes = 0;
        }
        result.Append('\\', slashes * 2); result.Append('"');
        return result.ToString();
    }

    private static void Require(bool success, string operation)
    {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error(), operation + " failed");
    }

    private static void DrainJob(IntPtr job)
    {
        Require(TerminateJobObject(job, 1), "TerminateJobObject");
        // Termination is asynchronous. Wait for actual kernel ownership cleanup,
        // not only root exit; otherwise a queued followup could overlap children.
        while (true)
        {
            Accounting accounting;
            Require(QueryInformationJobObject(job, 1, out accounting, (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero), "QueryInformationJobObject");
            if (accounting.ActiveProcesses == 0) return;
            System.Threading.Thread.Sleep(5);
        }
    }

    public static int Main(string[] args)
    {
        IntPtr job = IntPtr.Zero, daemon = IntPtr.Zero;
        EventWaitHandle cancelled = new EventWaitHandle(false, EventResetMode.ManualReset);
        NamedPipeClientStream control = null;
        ProcessInfo child = new ProcessInfo();
        bool assigned = false;
        try
        {
            if (args.Length < 3) throw new ArgumentException("Expected owner PID, control pipe and executable");
            uint owner;
            if (!uint.TryParse(args[0], out owner) || owner == 0) throw new ArgumentException("Invalid owner PID");
            daemon = OpenProcess(Synchronize, false, owner);
            Require(daemon != IntPtr.Zero, "OpenProcess(owner)");
            control = new NamedPipeClientStream(".", args[1], PipeDirection.In);
            control.Connect(5000);
            Thread controlThread = new Thread(delegate() {
                try { control.ReadByte(); } catch (IOException) {} catch (ObjectDisposedException) {}
                try { cancelled.Set(); } catch (ObjectDisposedException) {}
            });
            controlThread.IsBackground = true; controlThread.Start();
            job = CreateJobObject(IntPtr.Zero, null);
            Require(job != IntPtr.Zero, "CreateJobObject");
            ExtendedLimits limits = new ExtendedLimits();
            limits.Basic.Flags = JobKillOnClose;
            Require(SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits))), "SetInformationJobObject");
            StartupInfo startup = new StartupInfo();
            startup.Size = Marshal.SizeOf(typeof(StartupInfo)); startup.Flags = StartUseStdHandles;
            startup.Input = GetStdHandle(-10); startup.Output = GetStdHandle(-11); startup.Error = GetStdHandle(-12);
            foreach (IntPtr handle in new IntPtr[] { startup.Input, startup.Output, startup.Error }) Require(SetHandleInformation(handle, 1, 1), "SetHandleInformation(stdio)");
            StringBuilder commandLine = new StringBuilder();
            for (int i = 2; i < args.Length; i++) { if (i > 2) commandLine.Append(' '); commandLine.Append(Quote(args[i])); }
            IntPtr cancel = cancelled.SafeWaitHandle.DangerousGetHandle();
            if (WaitForSingleObject(daemon, 0) == 0 || WaitForSingleObject(cancel, 0) == 0) return 125;
            Require(CreateProcess(args[2], commandLine, IntPtr.Zero, IntPtr.Zero, true, CreateSuspended | CreateNoWindow, IntPtr.Zero, Environment.CurrentDirectory, ref startup, out child), "CreateProcess");
            Require(AssignProcessToJobObject(job, child.Process), "AssignProcessToJobObject"); assigned = true;
            Require(ResumeThread(child.Thread) != Infinite, "ResumeThread");
            CloseHandle(child.Thread); child.Thread = IntPtr.Zero;
            uint result = WaitForMultipleObjects(3, new IntPtr[] { child.Process, daemon, cancel }, false, Infinite);
            if (result == WaitFailed) throw new Win32Exception(Marshal.GetLastWin32Error(), "WaitForMultipleObjects failed");
            uint code = 125;
            if (result == 0) Require(GetExitCodeProcess(child.Process, out code), "GetExitCodeProcess");
            DrainJob(job);
            return unchecked((int)code);
        }
        catch (Exception error)
        {
            // No argument, path, prompt or environment content is printed.
            Console.Error.WriteLine("OmnisAgent process ownership failed: " + (error is Win32Exception ? ((Win32Exception)error).NativeErrorCode.ToString() : error.GetType().Name));
            return 126;
        }
        finally
        {
            if (child.Process != IntPtr.Zero && !assigned) { TerminateProcess(child.Process, 126); WaitForSingleObject(child.Process, 5000); }
            if (job != IntPtr.Zero) CloseHandle(job);
            if (child.Thread != IntPtr.Zero) CloseHandle(child.Thread);
            if (child.Process != IntPtr.Zero) CloseHandle(child.Process);
            if (control != null) control.Dispose();
            cancelled.Dispose();
            if (daemon != IntPtr.Zero) CloseHandle(daemon);
        }
    }
}
