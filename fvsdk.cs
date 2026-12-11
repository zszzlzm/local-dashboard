// FrameView SDK 读取器 —— 零依赖（仅 Windows 自带 .NET Framework）
// 编译: csc.exe -nologo -target:exe -platform:x64 -out:fvsdk.exe fvsdk.cs
// 用法: fvsdk.exe --once          输出一次 JSON 后退出
//       fvsdk.exe --serve         常驻；每收到一行 stdin 输出一行 JSON
//
// 逆向要点备忘：
//   * FvSDK_x64.dll 只导出 fv_QueryInterface(uint id) -> void*（直接返回函数指针）
//   * 17 个 API 的 id 由 .data 段 RVA 0x44150 的分发表 + 函数内字符串引用确定
//   * FvSession 是 64 位不透明句柄
//   * StartSession 可能返回 0x14(SESSION_IN_PROGRESS)（上次崩溃的残留标志）：先 Stop 一次再 Start 即可
//   * Samples 结构 version 必须是 sizeof(Samples)=24|(1<<16)；且必须预填每个元素
//     的 baseversion@0=16|(1<<16) 与 version@16=structSize|(1<<16)，否则 ReadData 返回 0x11(INVALID_VERSION)
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;

static class FvSdk
{
    const string DefaultDll = @"C:\Program Files\NVIDIA Corporation\FrameViewSDK\SDK\Public_Release\FvSDK_x64.dll";

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr LoadLibraryW(string path);
    [DllImport("kernel32.dll", CharSet = CharSet.Ansi, SetLastError = true)]
    static extern IntPtr GetProcAddress(IntPtr h, string name);

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] delegate IntPtr QueryInterfaceFn(uint id);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] delegate int VoidFn();
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] delegate int CreateSessionFn(out IntPtr session);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] delegate int SessionFn(IntPtr session);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] delegate int EnableMetricsFn(IntPtr session, int[] types, uint count);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] delegate int SampleDataFn(IntPtr session, int flags);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] delegate int ReadDataFn(IntPtr session, IntPtr pSamples, uint sampleCount);

    // 分发表 id
    const uint ID_CREATE_SESSION = 0, ID_DESTROY_SESSION = 1, ID_ENABLE_METRICS = 2,
               ID_SAMPLE_DATA = 3, ID_READ_DATA = 4, ID_START_SESSION = 5,
               ID_STOP_SESSION = 6, ID_INITIALIZE = 7, ID_SHUTDOWN = 8;

    // 指标枚举
    const int eGPUFreq      = unchecked((int)0x567A179A);
    const int eGPUTemp      = unchecked((int)0x0ADD87E5);
    const int eGPUUtil      = unchecked((int)0xDFE8B08C);
    const int eGPUMemFreq   = unchecked((int)0x933377A0);
    const int eGPUVoltage   = unchecked((int)0x06BF2EBE);
    const int eGPUFanSpeed  = unchecked((int)0x4D8E9794);
    const int eCPUUtil      = unchecked((int)0x2BA7949F);
    const int eCPUPwr       = unchecked((int)0xBB272534);
    const int eCPUFreq      = unchecked((int)0xA2353389);
    const int eCPUPkgTemp   = unchecked((int)0xB0CCC37A);

    static readonly int[] EnableList = {
        eGPUTemp, eGPUUtil, eGPUFreq, eGPUMemFreq, eGPUVoltage, eGPUFanSpeed,
        eCPUUtil, eCPUPwr, eCPUFreq, eCPUPkgTemp
    };

    static QueryInterfaceFn _qi;
    static CreateSessionFn _create;
    static SessionFn _start, _stop, _destroy;
    static EnableMetricsFn _enable;
    static SampleDataFn _sample;
    static ReadDataFn _read;
    static VoidFn _init, _shutdown;
    static IntPtr _hMod, _session;
    static bool _initialized;
    static string _err = "";

    static T Fn<T>(uint id) where T : class
    {
        IntPtr p = _qi(id);
        if (p == IntPtr.Zero) throw new InvalidOperationException("fv_QueryInterface(" + id + ")=NULL");
        return (T)(object)Marshal.GetDelegateForFunctionPointer(p, typeof(T));
    }

    static bool Open(string dllPath)
    {
        _hMod = LoadLibraryW(dllPath);
        if (_hMod == IntPtr.Zero) { _err = "LoadLibrary 失败 err=" + Marshal.GetLastWin32Error(); return false; }
        IntPtr pQi = GetProcAddress(_hMod, "fv_QueryInterface");
        if (pQi == IntPtr.Zero) { _err = "找不到导出 fv_QueryInterface"; return false; }
        _qi = (QueryInterfaceFn)Marshal.GetDelegateForFunctionPointer(pQi, typeof(QueryInterfaceFn));
        try
        {
            _create   = Fn<CreateSessionFn>(ID_CREATE_SESSION);
            _destroy  = Fn<SessionFn>(ID_DESTROY_SESSION);
            _enable   = Fn<EnableMetricsFn>(ID_ENABLE_METRICS);
            _sample   = Fn<SampleDataFn>(ID_SAMPLE_DATA);
            _read     = Fn<ReadDataFn>(ID_READ_DATA);
            _start    = Fn<SessionFn>(ID_START_SESSION);
            _stop     = Fn<SessionFn>(ID_STOP_SESSION);
            _init     = Fn<VoidFn>(ID_INITIALIZE);
            _shutdown = Fn<VoidFn>(ID_SHUTDOWN);
        }
        catch (Exception ex) { _err = ex.Message; return false; }
        return true;
    }

    static string Hint(int r)
    {
        switch (r)
        {
            case 0x14: return " FV_SDK_SESSION_IN_PROGRESS";
            case 0x15: return " FV_SDK_SESSION_NOT_STARTED";
            case 0x08: return " FV_INVALID_METRIC";
            case 0x09: return " FV_METRIC_NOT_ENABLED";
            case 0x10: return " FV_INSUFFICIENT_BUFFER";
            case 0x11: return " FV_INVALID_VERSION";
            case 0x04: return " FV_INVALID_SESSION";
            case 0x07: return " FV_SERVICE_ERROR";
            case 0x03: return " FV_NO_DATA";
            case 0x05: return " FV_NOT_IMPLEMENTED";
            default: return "";
        }
    }

    static bool StartSession()
    {
        int r = _init();
        if (r != 0) { _err = "Initialize=" + r + Hint(r); return false; }
        _initialized = true;

        r = _create(out _session);
        if (r != 0 || _session == IntPtr.Zero) { _err = "CreateSession=" + r + Hint(r); return false; }

        r = _start(_session);
        if (r == 0x14) { _stop(_session); r = _start(_session); } // 清残留
        if (r != 0) { _err = "StartSession=" + r + Hint(r); return false; }

        r = _enable(_session, EnableList, (uint)EnableList.Length);
        if (r != 0) { _err = "EnableMetrics=" + r + Hint(r); return false; }
        return true;
    }

    static void EndSession()
    {
        try { if (_session != IntPtr.Zero) { _stop(_session); _destroy(_session); } } catch { }
        _session = IntPtr.Zero;
        try { if (_initialized) _shutdown(); } catch { }
        _initialized = false;
    }

    // ---- 指标布局表（逆向实验确定）----
    struct Layout { public int Size; public int Off; public int IndexOff; public bool IsInt; }
    static Layout L(int size, int off, int idxOff, bool isInt)
    { Layout l; l.Size = size; l.Off = off; l.IndexOff = idxOff; l.IsInt = isInt; return l; }

    static Layout GetLayout(int t)
    {
        if (t == eCPUFreq)     return L(24, 20, -1, true);   // u32 mCPUFreq
        if (t == eCPUPkgTemp)  return L(32, 24, -1, false);  // double
        if (t == eCPUUtil)     return L(32, 24, -1, false);
        if (t == eCPUPwr)      return L(48, 24, -1, false);  // mPkgPwr
        if (t == eGPUFanSpeed) return L(48, 40, 32, false);  // double mFanSpeed, size_t mFanIndex@32
        return L(40, 32, -1, false);                         // GPU 温度/占用/频率/显存频率/电压
    }

    const int SamplesSize = 24;
    const int BaseVersion = 16 | (1 << 16); // sizeof(BaseMetric_v1)=16

    // 读取某指标的全部待取样本；元素按 (值, 索引) 成对返回
    static List<double[]> ReadMetric(int type, out int status)
    {
        status = 0;
        Layout ly = GetLayout(type);
        IntPtr pSamples = Marshal.AllocHGlobal(SamplesSize);
        IntPtr pData = IntPtr.Zero;
        try
        {
            // pass 1: mData = NULL
            Marshal.WriteInt32(pSamples, 0, SamplesSize | (1 << 16));
            Marshal.WriteInt32(pSamples, 4, type);
            Marshal.WriteInt64(pSamples, 8, 0);
            Marshal.WriteIntPtr(pSamples, 16, IntPtr.Zero);
            int r1 = _read(_session, pSamples, 1);
            // 0x10 = INSUFFICIENT_BUFFER, 2 = MORE_DATA, 0 = 已无样本
            if (r1 != 0x10 && r1 != 2 && r1 != 0) { status = r1; return null; }

            long n = Marshal.ReadInt64(pSamples, 8);
            if (n <= 0) return new List<double[]>();
            if (n > 2048) n = 2048;

            int total = (int)(n * ly.Size);
            pData = Marshal.AllocHGlobal(total);
            for (int i = 0; i < total; i++) Marshal.WriteByte(pData, i, 0);
            // 必须预填版本，否则 INVALID_VERSION
            for (long k = 0; k < n; k++)
            {
                Marshal.WriteInt32(pData, (int)(k * ly.Size), BaseVersion);
                Marshal.WriteInt32(pData, (int)(k * ly.Size + 16), ly.Size | (1 << 16));
            }

            // pass 2: 提供缓冲区
            Marshal.WriteInt32(pSamples, 0, SamplesSize | (1 << 16));
            Marshal.WriteInt32(pSamples, 4, type);
            Marshal.WriteInt64(pSamples, 8, n);
            Marshal.WriteIntPtr(pSamples, 16, pData);
            int r2 = _read(_session, pSamples, 1);
            if (r2 != 0) { status = r2; return null; }

            long got = Marshal.ReadInt64(pSamples, 8);
            if (got > n) got = n;

            List<double[]> res = new List<double[]>((int)got);
            for (long k = 0; k < got; k++)
            {
                int b = (int)(k * ly.Size);
                double v = ly.IsInt
                    ? (double)Marshal.ReadInt32(pData, b + ly.Off)
                    : BitConverter.Int64BitsToDouble(Marshal.ReadInt64(pData, b + ly.Off));
                double idx = ly.IndexOff >= 0 ? Marshal.ReadInt32(pData, b + ly.IndexOff) : -1;
                res.Add(new double[] { v, idx });
            }
            return res;
        }
        finally
        {
            if (pData != IntPtr.Zero) Marshal.FreeHGlobal(pData);
            Marshal.FreeHGlobal(pSamples);
        }
    }

    static string F(double v, int d)
    {
        if (double.IsNaN(v) || double.IsInfinity(v)) return "null";
        return Math.Round(v, d).ToString(CultureInfo.InvariantCulture);
    }

    static string Key(string name, List<double[]> s, int digits, StringBuilder log)
    {
        if (s == null) return "\"" + name + "\":null";
        if (s.Count == 0) return "\"" + name + "\":null";
        // 取最后一个样本作为当前值
        double last = s[s.Count - 1][0];
        if (double.IsNaN(last) || double.IsInfinity(last) || last < -1e9 || last > 1e9)
            return "\"" + name + "\":null";
        return "\"" + name + "\":" + F(last, digits);
    }

    static string Sample()
    {
        // 服务端刚启动时可能 FV_NO_DATA(3)，短暂重试
        int sr = 3;
        for (int i = 0; i < 10; i++)
        {
            sr = _sample(_session, 0);
            if (sr == 0) break;
            System.Threading.Thread.Sleep(200);
        }

        var parts = new List<string>();
        var errs = new List<string>();
        var log = new StringBuilder();

        Func<string, int, int, string> one = (name, type, digits) =>
        {
            int st;
            List<double[]> s = ReadMetric(type, out st);
            if (s == null) { errs.Add(name + ":" + st + Hint(st)); return "\"" + name + "\":null"; }
            return Key(name, s, digits, log);
        };

        parts.Add(one("cpuPkgTemp", eCPUPkgTemp, 1));
        parts.Add(one("cpuPwr", eCPUPwr, 2));
        parts.Add(one("cpuFreq", eCPUFreq, 0));
        parts.Add(one("cpuUtil", eCPUUtil, 1));
        parts.Add(one("gpuTemp", eGPUTemp, 1));
        parts.Add(one("gpuUtil", eGPUUtil, 1));
        parts.Add(one("gpuFreq", eGPUFreq, 0));
        parts.Add(one("gpuMemFreq", eGPUMemFreq, 0));
        parts.Add(one("gpuVoltageMv", eGPUVoltage, 0));

        // GPU 风扇：按 mFanIndex 取每个风扇最后一个值
        {
            int st;
            List<double[]> s = ReadMetric(eGPUFanSpeed, out st);
            if (s != null && s.Count > 0)
            {
                var byFan = new Dictionary<int, double>();
                foreach (double[] e in s)
                {
                    int idx = e[1] < 0 ? 0 : (int)e[1];
                    byFan[idx] = e[0];
                }
                var idxs = new List<int>(byFan.Keys); idxs.Sort();
                var fanParts = new List<string>();
                double maxRpm = 0;
                foreach (int i in idxs)
                {
                    double v = byFan[i];
                    if (double.IsNaN(v) || v < 0 || v > 20000) continue;
                    fanParts.Add(F(v, 0));
                    if (v > maxRpm) maxRpm = v;
                }
                if (fanParts.Count > 0)
                {
                    parts.Add("\"gpuFans\":[" + string.Join(",", fanParts.ToArray()) + "]");
                    parts.Add("\"gpuFanRpm\":" + F(maxRpm, 0));
                }
                else { parts.Add("\"gpuFans\":null"); parts.Add("\"gpuFanRpm\":null"); }
            }
            else
            {
                if (s == null) errs.Add("gpuFanRpm:" + st + Hint(st));
                parts.Add("\"gpuFans\":null");
                parts.Add("\"gpuFanRpm\":null");
            }
        }

        var sb = new StringBuilder();
        sb.Append("{\"ok\":true");
        sb.Append(",\"sampleStatus\":").Append(sr);
        sb.Append(',').Append(string.Join(",", parts.ToArray()));
        if (errs.Count > 0) sb.Append(",\"metricErrors\":\"").Append(string.Join(";", errs.ToArray())).Append('"');
        sb.Append('}');
        return sb.ToString();
    }

    static string Esc(string s)
    {
        return s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", " ").Replace("\n", " ");
    }

    static int Main(string[] args)
    {
        Console.OutputEncoding = Encoding.UTF8;
        string mode = args.Length > 0 ? args[0] : "--once";
        string dll = args.Length > 1 ? args[1] : DefaultDll;

        if (!Open(dll)) { Console.WriteLine("{\"ok\":false,\"error\":\"" + Esc(_err) + "\"}"); return 1; }
        if (!StartSession()) { Console.WriteLine("{\"ok\":false,\"error\":\"" + Esc(_err) + "\"}"); EndSession(); return 2; }

        if (mode == "--serve")
        {
            System.Threading.Thread.Sleep(1200); // 等首帧数据
            string line;
            while ((line = Console.ReadLine()) != null)
            {
                line = line.Trim();
                if (line.Length == 0) continue;
                if (line == "Q") break;
                try { Console.WriteLine(Sample()); }
                catch (Exception ex)
                {
                    Console.WriteLine("{\"ok\":false,\"error\":\"" + Esc(ex.GetType().Name + ": " + ex.Message) + "\"}");
                }
                Console.Out.Flush();
            }
            EndSession();
            return 0;
        }

        System.Threading.Thread.Sleep(1200);
        Console.WriteLine(Sample());
        EndSession();
        return 0;
    }
}
