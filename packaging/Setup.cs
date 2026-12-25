using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
class Setup {
  static int Main(string[] args) {
    string temp = Path.Combine(Path.GetTempPath(),"Forge-"+Guid.NewGuid());
    try {
      Directory.CreateDirectory(temp);
      using (var data = Assembly.GetExecutingAssembly().GetManifestResourceStream("bundle"))
      using (var zip = new ZipArchive(data)) zip.ExtractToDirectory(temp);
      var ps = Path.Combine(Environment.SystemDirectory,@"WindowsPowerShell\v1.0\powershell.exe");
      var cmd = new ProcessStartInfo(ps, "-NoProfile -ExecutionPolicy Bypass -File install.ps1" +
        (Array.IndexOf(args,"--test") >= 0 ? " -TestOnly" : ""));
      cmd.WorkingDirectory = temp;
      cmd.UseShellExecute = false;
      using (var child = Process.Start(cmd)) {
        child.WaitForExit();
        if (child.ExitCode == 0) return 0;
      }
    } catch (Exception ex) { Console.Error.WriteLine(ex.Message); }
    finally {
      try { Directory.Delete(temp,true); } catch (IOException) {} catch (UnauthorizedAccessException) {}
    }
    Console.Error.WriteLine("Forge Setup failed. Press Enter.");
    if (args.Length == 0) Console.ReadLine();
    return 1;
  }
}
