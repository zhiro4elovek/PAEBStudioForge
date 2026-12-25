using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

public static class ForgeShortcut {
  [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellLinkW {
    // Preserve vtable slots for unused methods.
    void GetPath();
    void GetIDList();
    void SetIDList();
    void GetDescription();
    void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string value);
    void GetWorkingDirectory();
    void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string value);
    void GetArguments();
    void SetArguments();
    void GetHotkey();
    void SetHotkey();
    void GetShowCmd();
    void SetShowCmd();
    void GetIconLocation();
    void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string value, int index);
    void SetRelativePath();
    void Resolve();
    void SetPath([MarshalAs(UnmanagedType.LPWStr)] string value);
  }
  public static void Save(string file, string target, string folder, string description) {
    var type = Type.GetTypeFromCLSID(new Guid("00021401-0000-0000-C000-000000000046"));
    var link = (IShellLinkW)Activator.CreateInstance(type);
    try {
      link.SetPath(target);
      link.SetWorkingDirectory(folder);
      link.SetDescription(description);
      if (target.EndsWith(".exe")) link.SetIconLocation(target, 0);
      ((IPersistFile)link).Save(file, true);
    } finally { Marshal.ReleaseComObject(link); }
  }
}
