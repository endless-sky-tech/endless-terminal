// Windows Runtime 与 D3D11 ABI，供常驻 .NET Framework worker 调用。
internal sealed class WindowGraphicsCapture : IDisposable
{
    const int Bgra8 = 87;
    const uint MaxPixels = 32 * 1024 * 1024;
    static readonly Guid ItemInterop = new Guid("3628e81b-3cac-4c60-b7f4-23ce0e0c3356");
    static readonly Guid Item = new Guid("79c3f95b-31f7-4ec2-a464-632ef5d30760");
    static readonly Guid PoolStatics = new Guid("589b103f-6bbc-5df5-a991-02e28b3b66d5");
    static readonly Guid Session2 = new Guid("2c39ae40-7d2e-5044-804e-8b6799d4cf9e");
    static readonly Guid Closable = new Guid("30d5a829-7fa4-4026-83bb-d75bae4ea99e");
    static readonly Guid DxgiDevice = new Guid("54ec77fa-1377-44e6-8c32-88fd5f44c84c");
    static readonly Guid DxgiAccess = new Guid("a9b3d012-3df2-4ee3-b8d1-8695f457d3c1");
    static readonly Guid Texture2D = new Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c");

    [StructLayout(LayoutKind.Sequential)] struct SizeInt { public int Width, Height; }
    [StructLayout(LayoutKind.Sequential)] struct TextureDesc
    {
        public uint Width, Height, MipLevels, ArraySize, Format, SampleCount, SampleQuality;
        public uint Usage, BindFlags, CpuAccessFlags, MiscFlags;
    }
    [StructLayout(LayoutKind.Sequential)] struct Mapped
    {
        public IntPtr Data;
        public uint RowPitch, DepthPitch;
    }

    [DllImport("combase.dll")] static extern int RoInitialize(uint mode);
    [DllImport("combase.dll")] static extern void RoUninitialize();
    [DllImport("combase.dll", CharSet = CharSet.Unicode)] static extern int WindowsCreateString(string value, int length, out IntPtr handle);
    [DllImport("combase.dll")] static extern int WindowsDeleteString(IntPtr handle);
    [DllImport("combase.dll")] static extern int RoGetActivationFactory(IntPtr className, ref Guid iid, out IntPtr result);
    [DllImport("d3d11.dll")] static extern int D3D11CreateDevice(IntPtr adapter, int driver, IntPtr software, uint flags, IntPtr levels,
        uint levelCount, uint sdkVersion, out IntPtr device, out int level, out IntPtr context);
    [DllImport("d3d11.dll")] static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr device, out IntPtr result);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CreateItem(IntPtr self, IntPtr window, ref Guid iid, out IntPtr item);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetSize(IntPtr self, out SizeInt size);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CreatePool(IntPtr self, IntPtr device, int format, int count, SizeInt size, out IntPtr pool);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CreateSession(IntPtr self, IntPtr item, out IntPtr session);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int DoCall(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int SetBool(IntPtr self, byte value);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetObject(IntPtr self, out IntPtr result);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetInterface(IntPtr self, ref Guid iid, out IntPtr result);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void GetDesc(IntPtr self, out TextureDesc desc);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CreateTexture(IntPtr self, ref TextureDesc desc, IntPtr data, out IntPtr result);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void CopyResource(IntPtr self, IntPtr dst, IntPtr src);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int MapTexture(IntPtr self, IntPtr texture, uint subresource, int mode, uint flags, out Mapped result);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void UnmapTexture(IntPtr self, IntPtr texture, uint subresource);

    readonly List<IntPtr> references = new List<IntPtr>();
    readonly List<IntPtr> closeable = new List<IntPtr>();

    WindowGraphicsCapture() { Check(RoInitialize(1)); }

    public static Bitmap Capture(IntPtr window)
    {
        using (var capture = new WindowGraphicsCapture()) return capture.ReadWindow(window);
    }

    Bitmap ReadWindow(IntPtr window)
    {
        var factory = Factory("Windows.Graphics.Capture.GraphicsCaptureItem", ItemInterop);
        var itemIid = Item;
        IntPtr item;
        Check(Method<CreateItem>(factory, 3)(factory, window, ref itemIid, out item));
        Own(item);
        SizeInt size;
        Check(Method<GetSize>(item, 7)(item, out size));
        CheckSize(size);

        IntPtr device, context;
        int level;
        int result = D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out device, out level, out context);
        if (result < 0) result = D3D11CreateDevice(IntPtr.Zero, 5, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out device, out level, out context);
        Check(result);
        Own(device);
        Own(context);
        IntPtr runtimeDevice;
        Check(CreateDirect3D11DeviceFromDXGIDevice(Query(device, DxgiDevice), out runtimeDevice));
        Own(runtimeDevice);

        var poolFactory = Factory("Windows.Graphics.Capture.Direct3D11CaptureFramePool", PoolStatics);
        IntPtr pool, session, sessionOptions;
        Check(Method<CreatePool>(poolFactory, 6)(poolFactory, runtimeDevice, Bgra8, 1, size, out pool));
        TrackClose(pool);
        Check(Method<CreateSession>(pool, 10)(pool, item, out session));
        TrackClose(session);
        var optionsIid = Session2;
        if (Marshal.QueryInterface(session, ref optionsIid, out sessionOptions) == 0)
        {
            Own(sessionOptions);
            Check(Method<SetBool>(sessionOptions, 7)(sessionOptions, 0));
        }
        Check(Method<DoCall>(session, 6)(session));

        var timer = Stopwatch.StartNew();
        var next = Method<GetObject>(pool, 7);
        while (timer.ElapsedMilliseconds < 1800)
        {
            IntPtr frame;
            Check(next(pool, out frame));
            if (frame != IntPtr.Zero)
            {
                TrackClose(frame);
                return ReadFrame(frame, device, context);
            }
            Thread.Sleep(15);
        }
        throw new TimeoutException("Windows Graphics Capture did not produce a frame.");
    }

    Bitmap ReadFrame(IntPtr frame, IntPtr device, IntPtr context)
    {
        SizeInt size;
        Check(Method<GetSize>(frame, 8)(frame, out size));
        CheckSize(size);
        IntPtr surface, texture;
        Check(Method<GetObject>(frame, 6)(frame, out surface));
        Own(surface);
        var access = Query(surface, DxgiAccess);
        var textureIid = Texture2D;
        Check(Method<GetInterface>(access, 3)(access, ref textureIid, out texture));
        Own(texture);

        TextureDesc desc;
        Method<GetDesc>(texture, 10)(texture, out desc);
        if (desc.Width < size.Width || desc.Height < size.Height || (ulong)desc.Width * desc.Height > MaxPixels || desc.Format != Bgra8)
            throw new InvalidOperationException("The window changed size or format during capture.");
        desc.Usage = 3;
        desc.CpuAccessFlags = 0x20000;
        desc.BindFlags = 0;
        desc.MiscFlags = 0;
        IntPtr staging;
        Check(Method<CreateTexture>(device, 5)(device, ref desc, IntPtr.Zero, out staging));
        Own(staging);
        Method<CopyResource>(context, 47)(context, staging, texture);
        Mapped mapped;
        Check(Method<MapTexture>(context, 14)(context, staging, 0, 1, 0, out mapped));
        try { return CopyPixels(mapped, size); }
        finally { Method<UnmapTexture>(context, 15)(context, staging, 0); }
    }

    static Bitmap CopyPixels(Mapped source, SizeInt size)
    {
        var bitmap = new Bitmap(size.Width, size.Height, PixelFormat.Format32bppRgb);
        try
        {
            var target = bitmap.LockBits(new Rectangle(0, 0, size.Width, size.Height), ImageLockMode.WriteOnly, bitmap.PixelFormat);
            try
            {
                var row = new byte[size.Width * 4];
                for (int y = 0; y < size.Height; y++)
                {
                    Marshal.Copy(IntPtr.Add(source.Data, checked(y * (int)source.RowPitch)), row, 0, row.Length);
                    Marshal.Copy(row, 0, IntPtr.Add(target.Scan0, y * target.Stride), row.Length);
                }
            }
            finally { bitmap.UnlockBits(target); }
            return bitmap;
        }
        catch { bitmap.Dispose(); throw; }
    }

    static void CheckSize(SizeInt size)
    {
        if (size.Width <= 0 || size.Height <= 0 || (long)size.Width * size.Height > MaxPixels)
            throw new InvalidOperationException("The window dimensions are outside the capture limit.");
    }

    IntPtr Factory(string name, Guid iid)
    {
        IntPtr value, factory;
        Check(WindowsCreateString(name, name.Length, out value));
        try { Check(RoGetActivationFactory(value, ref iid, out factory)); }
        finally { WindowsDeleteString(value); }
        return Own(factory);
    }

    IntPtr Query(IntPtr value, Guid iid)
    {
        IntPtr result;
        Check(Marshal.QueryInterface(value, ref iid, out result));
        return Own(result);
    }

    IntPtr Own(IntPtr value) { references.Add(value); return value; }
    void TrackClose(IntPtr value) { Own(value); closeable.Add(value); }

    static T Method<T>(IntPtr instance, int slot) where T : class
    {
        var address = Marshal.ReadIntPtr(Marshal.ReadIntPtr(instance), slot * IntPtr.Size);
        return (T)(object)Marshal.GetDelegateForFunctionPointer(address, typeof(T));
    }

    static void Check(int hr) { if (hr < 0) Marshal.ThrowExceptionForHR(hr); }

    public void Dispose()
    {
        for (int i = closeable.Count - 1; i >= 0; i--)
        {
            Guid iid = Closable;
            IntPtr value;
            if (Marshal.QueryInterface(closeable[i], ref iid, out value) != 0) continue;
            try { Method<DoCall>(value, 6)(value); }
            finally { Marshal.Release(value); }
        }
        for (int i = references.Count - 1; i >= 0; i--) Marshal.Release(references[i]);
        RoUninitialize();
    }
}
