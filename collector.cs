// 常驻采集器 —— 替代原先每 3 秒/15 秒 spawn 一次的 PowerShell
// 输出：stdout 每行一个 JSON 对象，Node 侧按行解析
//   {"t":"fast", "mem":{...}, "diskPerf":[...], "netPerf":[...]}   每 5 秒
//   {"t":"med",  "procs":[...], "pmap":{...}, "cpuFreq":..., "disks":[...]}  每 30 秒
// 用法：
//   collector.exe         常驻模式（stdin 关闭即自动退出，避免孤儿进程）
//   collector.exe --once  采一次 fast+med 后退出（自检用）
// 数据源：PerformanceCounter + IPInterfaceStatistics + GlobalMemoryStatusEx，
// 全部走系统性能计数器/原生 API，不启动 WMI 查询、不 spawn 子进程。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class Collector
{
    // ---------- 原生内存 API ----------
    [StructLayout(LayoutKind.Sequential)]
    struct MEMORYSTATUSEX
    {
        public uint dwLength;
        public uint dwMemoryLoad;
        public ulong ullTotalPhys;
        public ulong ullAvailPhys;
        public ulong ullTotalPageFile;
        public ulong ullAvailPageFile;
        public ulong ullTotalVirtual;
        public ulong ullAvailVirtual;
        public ulong ullAvailExtendedVirtual;
    }
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GlobalMemoryStatusEx(ref MEMORYSTATUSEX lpBuffer);

    // ---------- 磁盘性能计数器（常驻复用，避免首次 NextValue 返回 0） ----------
    class DiskCounters
    {
        public string Name;
        public PerformanceCounter Busy;
        public PerformanceCounter Resp;
        public PerformanceCounter Read;
        public PerformanceCounter Write;
    }
    static List<DiskCounters> diskCounters = new List<DiskCounters>();
    static PerformanceCounter cpuFreqCounter;

    // ---------- 网络差分 ----------
    class NetPrev
    {
        public long rx;
        public long tx;
        public double at;
    }
    static Dictionary<string, NetPrev> netPrev = new Dictionary<string, NetPrev>();
    static Stopwatch sw = Stopwatch.StartNew();

    class ProcInfo
    {
        public string name;
        public int pid;
        public long ws;
        public double cpu;
    }

    static readonly CultureInfo Inv = CultureInfo.InvariantCulture;

    // ---------- JSON 字符串转义 ----------
    static string J(string s)
    {
        if (string.IsNullOrEmpty(s)) return "";
        var sb = new StringBuilder(s.Length + 8);
        foreach (char c in s)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4", Inv));
                    else sb.Append(c);
                    break;
            }
        }
        return sb.ToString();
    }

    static void Emit(string json)
    {
        Console.Out.WriteLine(json);
        Console.Out.Flush();
    }

    static void InitCounters()
    {
        try
        {
            var cat = new PerformanceCounterCategory("PhysicalDisk");
            foreach (var inst in cat.GetInstanceNames())
            {
                if (inst == "_Total") continue;
                try
                {
                    var dc = new DiskCounters
                    {
                        Name = inst,
                        Busy = new PerformanceCounter("PhysicalDisk", "% Disk Time", inst),
                        Resp = new PerformanceCounter("PhysicalDisk", "Avg. Disk sec/Transfer", inst),
                        Read = new PerformanceCounter("PhysicalDisk", "Disk Read Bytes/sec", inst),
                        Write = new PerformanceCounter("PhysicalDisk", "Disk Write Bytes/sec", inst),
                    };
                    // 预热 rate 计数器
                    dc.Busy.NextValue(); dc.Resp.NextValue(); dc.Read.NextValue(); dc.Write.NextValue();
                    diskCounters.Add(dc);
                }
                catch { }
            }
        }
        catch (Exception e) { Console.Error.WriteLine("init disks: " + e.Message); }

        try
        {
            cpuFreqCounter = new PerformanceCounter("Processor Information", "Processor Frequency", "_Total");
            cpuFreqCounter.NextValue();
        }
        catch (Exception e) { Console.Error.WriteLine("init cpuFreq: " + e.Message); }
    }

    // ---------- 快环：内存 / 磁盘速度 / 网络速度 ----------
    static void SampleFast()
    {
        var sb = new StringBuilder(512);
        sb.Append("{\"t\":\"fast\"");

        // 内存（GlobalMemoryStatusEx，字节精度）
        try
        {
            var ms = new MEMORYSTATUSEX();
            ms.dwLength = (uint)Marshal.SizeOf(typeof(MEMORYSTATUSEX));
            if (GlobalMemoryStatusEx(ref ms))
            {
                sb.Append(",\"mem\":{\"total\":").Append(ms.ullTotalPhys.ToString(Inv))
                  .Append(",\"free\":").Append(ms.ullAvailPhys.ToString(Inv)).Append("}");
            }
        }
        catch (Exception e) { Console.Error.WriteLine("mem: " + e.Message); }

        // 磁盘实时性能
        sb.Append(",\"diskPerf\":[");
        bool first = true;
        foreach (var dc in diskCounters)
        {
            try
            {
                double busy = dc.Busy.NextValue();
                double sec = dc.Resp.NextValue();
                double r = dc.Read.NextValue();
                double w = dc.Write.NextValue();
                if (!first) sb.Append(',');
                first = false;
                sb.Append("{\"name\":\"").Append(J(dc.Name)).Append("\"")
                  .Append(",\"busy\":").Append(Math.Round(busy).ToString(Inv))
                  // Avg. Disk sec/Transfer 单位是秒，换算成毫秒（修复旧 PS 脚本 /10000 的单位错误）
                  .Append(",\"resp\":").Append(Math.Round(sec * 1000.0, 1).ToString(Inv))
                  .Append(",\"r\":").Append(((long)r).ToString(Inv))
                  .Append(",\"w\":").Append(((long)w).ToString(Inv))
                  .Append("}");
            }
            catch { }
        }
        sb.Append("]");

        // 网络实时速度（累计字节差分 / 实际间隔秒数）
        double now = sw.Elapsed.TotalSeconds;
        sb.Append(",\"netPerf\":[");
        first = true;
        try
        {
            foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (ni.OperationalStatus != OperationalStatus.Up) continue;
                if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                if (ni.NetworkInterfaceType == NetworkInterfaceType.Tunnel) continue;
                IPInterfaceStatistics st;
                try { st = ni.GetIPStatistics(); } catch { continue; }
                long rx = st.BytesReceived, tx = st.BytesSent;
                long speed = ni.Speed;
                double rxRate = 0, txRate = 0;
                NetPrev p;
                if (netPrev.TryGetValue(ni.Id, out p))
                {
                    double dt = now - p.at;
                    if (dt > 0.05)
                    {
                        rxRate = Math.Max(0, (rx - p.rx) / dt);
                        txRate = Math.Max(0, (tx - p.tx) / dt);
                    }
                    p.rx = rx; p.tx = tx; p.at = now;
                }
                else
                {
                    netPrev[ni.Id] = new NetPrev { rx = rx, tx = tx, at = now };
                }
                if (!first) sb.Append(',');
                first = false;
                sb.Append("{\"name\":\"").Append(J(ni.Description)).Append("\"")
                  .Append(",\"rx\":").Append(((long)Math.Round(rxRate)).ToString(Inv))
                  .Append(",\"tx\":").Append(((long)Math.Round(txRate)).ToString(Inv))
                  .Append(",\"bw\":").Append((speed > 0 ? speed : 0).ToString(Inv))
                  .Append("}");
            }
        }
        catch (Exception e) { Console.Error.WriteLine("net: " + e.Message); }
        sb.Append("]}");

        Emit(sb.ToString());
    }

    // ---------- 慢环：进程表 / pmap / CPU 频率 / 磁盘容量 ----------
    static void SampleMed()
    {
        var sb = new StringBuilder(8192);
        sb.Append("{\"t\":\"med\"");

        // 进程表 + pmap
        try
        {
            var all = Process.GetProcesses();
            var list = new List<ProcInfo>();
            var pmap = new StringBuilder(4096);
            pmap.Append(",\"pmap\":{");
            bool firstPm = true;
            foreach (var p in all)
            {
                try
                {
                    int pid = p.Id;
                    string name = p.ProcessName;
                    if (!firstPm) pmap.Append(',');
                    firstPm = false;
                    pmap.Append('"').Append(pid.ToString(Inv)).Append("\":\"").Append(J(name)).Append('"');

                    long ws = 0;
                    string title = "";
                    double cpuSec = 0;
                    try { ws = p.WorkingSet64; } catch { }
                    try { title = p.MainWindowTitle; } catch { }
                    try { cpuSec = p.TotalProcessorTime.TotalSeconds; } catch { }
                    if (!string.IsNullOrEmpty(title) || ws > 30 * 1024 * 1024)
                        list.Add(new ProcInfo { name = name, pid = pid, ws = ws, cpu = cpuSec });
                }
                catch { }
                finally { try { p.Dispose(); } catch { } }
            }
            pmap.Append("}");

            list.Sort((a, b) => b.ws.CompareTo(a.ws));
            sb.Append(",\"procs\":[");
            int n = 0;
            foreach (var p in list)
            {
                if (n >= 15) break;
                if (n > 0) sb.Append(',');
                sb.Append("{\"name\":\"").Append(J(p.name)).Append("\"")
                  .Append(",\"pid\":").Append(p.pid.ToString(Inv))
                  .Append(",\"mem\":").Append((p.ws / 1048576L).ToString(Inv))
                  .Append(",\"cpu\":").Append(Math.Round(p.cpu, 1).ToString(Inv))
                  .Append("}");
                n++;
            }
            sb.Append("]");
            sb.Append(pmap.ToString());
        }
        catch (Exception e) { Console.Error.WriteLine("procs: " + e.Message); }

        // CPU 频率（ProcessorFrequency，与旧 WMI 数据源一致）
        if (cpuFreqCounter != null)
        {
            try
            {
                float f = cpuFreqCounter.NextValue();
                sb.Append(",\"cpuFreq\":").Append(Math.Round((double)f, 0).ToString(Inv));
            }
            catch { }
        }

        // 磁盘容量
        sb.Append(",\"disks\":[");
        bool first = true;
        try
        {
            foreach (var d in DriveInfo.GetDrives())
            {
                try
                {
                    if (!d.IsReady) continue;
                    if (d.DriveType != DriveType.Fixed) continue;
                    if (!first) sb.Append(',');
                    first = false;
                    string dev = d.Name.TrimEnd('\\');
                    sb.Append("{\"device\":\"").Append(J(dev)).Append("\"")
                      .Append(",\"total\":").Append(d.TotalSize.ToString(Inv))
                      .Append(",\"free\":").Append(d.TotalFreeSpace.ToString(Inv))
                      .Append("}");
                }
                catch { }
            }
        }
        catch (Exception e) { Console.Error.WriteLine("disks: " + e.Message); }
        sb.Append("]}");

        Emit(sb.ToString());
    }

    static int Main(string[] args)
    {
        try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }

        bool once = false;
        foreach (var a in args) if (a == "--once") once = true;

        InitCounters();

        if (once)
        {
            Thread.Sleep(600);   // 让 rate 计数器产出有效值
            SampleFast();
            SampleMed();
            return 0;
        }

        // stdin 关闭（父进程退出/被杀）→ 自动退出，避免孤儿进程
        var stdinThread = new Thread(() =>
        {
            try { while (Console.In.ReadLine() != null) { } } catch { }
            Environment.Exit(0);
        });
        stdinThread.IsBackground = true;
        stdinThread.Start();

        long lastFast = -1, lastMed = -1;
        const long FAST_MS = 5000;
        const long MED_MS = 30000;
        while (true)
        {
            long now = sw.ElapsedMilliseconds;
            if (lastFast < 0 || now - lastFast >= FAST_MS)
            {
                lastFast = now;
                try { SampleFast(); } catch (Exception e) { Console.Error.WriteLine("fast: " + e.Message); }
            }
            if (lastMed < 0 || now - lastMed >= MED_MS)
            {
                lastMed = now;
                try { SampleMed(); } catch (Exception e) { Console.Error.WriteLine("med: " + e.Message); }
            }
            Thread.Sleep(200);
        }
    }
}
