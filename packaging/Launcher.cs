using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;

class Launcher : Form {
  readonly string app = AppDomain.CurrentDomain.BaseDirectory;
  readonly Label status = new Label();
  readonly Color accent = Color.FromArgb(255,164,95);
  bool busy;
  readonly string url;

  [STAThread]
  static void Main() {
    Application.EnableVisualStyles();
    Application.SetCompatibleTextRenderingDefault(false);
    Application.Run(new Launcher());
  }

  public Launcher() {
    Text = "Forge";
    Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
    FormBorderStyle = FormBorderStyle.FixedSingle;
    MaximizeBox = false;
    StartPosition = FormStartPosition.CenterScreen;
    BackColor = Color.FromArgb(25,29,36);
    ForeColor = Color.White;
    Font = new Font("Segoe UI",10);
    AutoScaleMode = AutoScaleMode.Dpi;
    AutoScaleDimensions = new SizeF(96,96);
    ClientSize = new Size(382,366);
    Caption("FORGE",16);
    int port;
    if (!int.TryParse(Environment.GetEnvironmentVariable("FORGE_PORT"), out port) || port < 1 || port > 65535) port = 4387;
    url = "http://127.0.0.1:" + port;
    var address = new TextBox { Text=url, ReadOnly=true, BorderStyle=BorderStyle.None,
      TextAlign=HorizontalAlignment.Right, BackColor=BackColor, ForeColor=ForeColor, TabStop=false };
    address.SetBounds(125,14,238,24);
    Controls.Add(address);
    ActionButton("Запустить",18,44,168,"launch.mjs --no-browser",true);
    ActionButton("Открыть в браузере",196,44,168,"launch.mjs --open-only",false);
    ActionButton("Остановить",18,94,168,"launch.mjs --stop",false);
    ActionButton("Перезапустить",196,94,168,"launch.mjs --restart --no-browser",false);
    ActionButton("Войти в аккаунты",18,144,346,"login.bat",false);
    Caption("TELEGRAM",207);
    ActionButton("Запустить бота",18,234,168,"telegram.mjs --start",false);
    ActionButton("Остановить бота",196,234,168,"telegram.mjs --stop",false);
    ActionButton("Настроить бота",18,284,346,"telegram-setup.bat",false);
    status.SetBounds(18,333,346,24);
    status.Text = "Закрытие меню не остановит Forge.";
    status.ForeColor = Color.FromArgb(182,192,207);
    status.Font = new Font("Segoe UI",9);
    status.AutoEllipsis = true;
    Controls.Add(status);
  }

  void Caption(string title, int y) {
    var label = new Label {Text=title, ForeColor=accent, Font=new Font("Segoe UI",9,FontStyle.Bold)};
    label.SetBounds(16,y,104,22);
    Controls.Add(label);
  }

  void ActionButton(string title,int x,int y,int width,string command,bool primary) {
    var button = new Button {
      Text=title, FlatStyle=FlatStyle.Flat, Cursor=Cursors.Hand,
      BackColor=primary ? accent : Color.FromArgb(46,53,65),
      ForeColor=primary ? BackColor : Color.White
    };
    button.FlatAppearance.BorderSize=0;
    button.SetBounds(x,y,width,41);
    button.Click += async delegate {
      if (busy) return;
      busy = true;
      foreach (Control item in Controls) if (item is Button) item.Enabled=false;
      status.Text = "Выполняется команда…";
      try {
        if (command.EndsWith(".bat")) {
          using (var p = Process.Start(new ProcessStartInfo(Path.Combine(app,command)) {
            WorkingDirectory=app,UseShellExecute=true
          })) {}
          status.Text = "Следуйте инструкциям в окне терминала.";
        } else {
          string result = await Task.Run(() => RunCommand(command));
          if (command.StartsWith("launch.mjs") && !command.Contains("--stop")) {
            try {
              using (var browser = Process.Start(new ProcessStartInfo(url) { UseShellExecute=true })) {}
            } catch (Exception ex) {
              throw new Exception("Откройте в браузере " + url + "\n" + ex.Message);
            }
          }
          status.Text = result;
        }
      } catch (Exception ex) {
        status.Text = "Команда не выполнена.";
        MessageBox.Show(this,ex.Message,"Forge",MessageBoxButtons.OK,MessageBoxIcon.Warning);
      } finally {
        busy=false;
        foreach (Control item in Controls) if (item is Button) item.Enabled=true;
      }
    };
    Controls.Add(button);
  }

  string RunCommand(string command) {
    string node = Path.Combine(app,@"node\node.exe");
    var start = new ProcessStartInfo(File.Exists(node) ? node : "node.exe",command) {
      WorkingDirectory=app,UseShellExecute=false,CreateNoWindow=true,
      RedirectStandardOutput=true,RedirectStandardError=true,
      StandardOutputEncoding=Encoding.UTF8,StandardErrorEncoding=Encoding.UTF8
    };
    using (var child=Process.Start(start)) {
      var errors=child.StandardError.ReadToEndAsync();
      string output=child.StandardOutput.ReadToEnd().Trim();
      child.WaitForExit();
      if (child.ExitCode!=0) {
        string message=errors.Result.Trim();
        int pos=message.IndexOf("Error: ");
        if (pos>=0) message=message.Substring(pos+7).Split('\n')[0];
        throw new Exception(message.Length>0 ? message : output);
      }
      if (command.StartsWith("telegram")) return output;
      if (command.Contains("--stop")) return "Forge и бот остановлены.";
      return command.Contains("--restart") ? "Forge перезапущен." : "Forge открыт в браузере.";
    }
  }
}
