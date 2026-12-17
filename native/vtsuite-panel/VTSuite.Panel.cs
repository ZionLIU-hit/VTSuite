using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using System.Web.Script.Serialization;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: System.Reflection.AssemblyTitle("VTSuite")]
[assembly: System.Reflection.AssemblyProduct("VTSuite")]
[assembly: System.Reflection.AssemblyDescription("VTSuite plugin window")]

namespace VTSuite.PanelHost {
    internal sealed class Placement {
        public int x { get; set; }
        public int y { get; set; }
        public int width { get; set; }
        public int height { get; set; }
    }

    internal sealed class Launch {
        public string url { get; set; }
        public string label { get; set; }
        public string profileDir { get; set; }
        public Placement bounds { get; set; }

        internal static Launch Read(string json) {
            if (String.IsNullOrEmpty(json) || json.Length > 32768) throw new InvalidDataException();
            var info = new JavaScriptSerializer().Deserialize<Launch>(json);
            Uri uri;
            if (info == null || info.bounds == null || !Uri.TryCreate(info.url, UriKind.Absolute, out uri)
                || (uri.Scheme != "http" && uri.Scheme != "https") || uri.Host != "127.0.0.1"
                || !String.IsNullOrEmpty(uri.UserInfo) || uri.Port < 1 || uri.Query.Length != 0
                || !System.Text.RegularExpressions.Regex.IsMatch(info.url,
                    @"\Ahttps?://127\.0\.0\.1:[0-9]{1,5}/vtsuite-window-[A-Za-z0-9_-]+#vtsuite-window=[A-Za-z0-9_-]+\z")
                || String.IsNullOrWhiteSpace(info.profileDir)
                || !System.Text.RegularExpressions.Regex.IsMatch(info.profileDir, @"\A[A-Za-z]:[\\/]")
                || info.bounds.width < 1 || info.bounds.height < 1)
                throw new InvalidDataException();
            info.profileDir = Path.GetFullPath(info.profileDir);
            return info;
        }
    }

    internal sealed class PluginWindow : Form {
        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hwnd);
        private Launch info;
        private bool parked;
        private readonly Uri origin;
        private readonly WebView2 view = new WebView2();
        private readonly System.Windows.Forms.Timer timeout = new System.Windows.Forms.Timer { Interval = 8000 };
        private bool allowClose, loading = true;
        private readonly bool hidden = Environment.GetEnvironmentVariable("VTSUITE_PANEL_SMOKE") == "1";

        public PluginWindow(Launch info) {
            this.info = info;
            origin = new Uri(info.url);
            Text = String.IsNullOrWhiteSpace(info.label) ? "VTSuite" : info.label;
            AutoScaleMode = AutoScaleMode.None;
            StartPosition = FormStartPosition.Manual;
            MinimumSize = new Size(480, 360);
            PositionPanel();
            if (hidden) { Opacity = 0; ShowInTaskbar = false; }
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            view.Dock = DockStyle.Fill;
            Controls.Add(view);
            timeout.Tick += (sender, args) => {
                timeout.Stop();
                if (MessageBox.Show(this,
                    "\u63d2\u4ef6\u6682\u65f6\u6ca1\u6709\u54cd\u5e94\u3002\u5f3a\u5236\u5173\u95ed\u53ef\u80fd\u4e22\u5931\u672a\u4fdd\u5b58\u7684\u4fee\u6539\u3002\u4ecd\u8981\u5173\u95ed\u5417\uff1f",
                    "VTSuite", MessageBoxButtons.YesNo, MessageBoxIcon.Warning,
                    MessageBoxDefaultButton.Button2) == DialogResult.Yes) ExitPanel();
            };
            FormClosed += (sender, args) => timeout.Dispose();
            Shown += Initialize;
        }

        private void PositionPanel() {
            // Query the physical monitor here, avoiding another host process on each open.
            Point cursor = Cursor.Position;
            Rectangle work = Screen.FromPoint(cursor).WorkingArea;
            int w = Math.Min(work.Width, Math.Max(MinimumSize.Width, info.bounds.width));
            int h = Math.Min(work.Height, Math.Max(MinimumSize.Height, info.bounds.height));
            int x = Math.Max(work.Left, Math.Min(work.Right - w, cursor.X - w / 2));
            int y = Math.Max(work.Top, Math.Min(work.Bottom - h, cursor.Y - 36));
            Bounds = new Rectangle(x, y, w, h);
        }

        private void Park() {
            if (allowClose || parked || loading) { ExitPanel(); return; }
            timeout.Stop();
            parked = true;
            Hide();
            view.CoreWebView2.Navigate("about:blank");
        }

        private void Reopen(Launch next) {
            if (!parked || !IsLocal(next.url) || next.profileDir != info.profileDir) {
                ExitPanel();
                return;
            }
            info = next;
            parked = false;
            loading = true;
            Text = info.label;
            WindowState = FormWindowState.Normal;
            PositionPanel();
            if (!hidden) Show();
            view.CoreWebView2.Navigate(next.url);
        }

        protected override bool ShowWithoutActivation { get { return hidden; } }

        private bool IsLocal(string value) {
            Uri candidate;
            return Uri.TryCreate(value, UriKind.Absolute, out candidate)
                && candidate.Scheme == origin.Scheme && candidate.Host == origin.Host
                && candidate.Port == origin.Port && candidate.UserInfo.Length == 0;
        }

        private async void Initialize(object sender, EventArgs args) {
            try {
                var reader = new Thread(ReadCommands) { IsBackground = true };
                reader.Start();
                CoreWebView2Environment.SetLoaderDllFolderPath(AppDomain.CurrentDomain.BaseDirectory);
                var environment = await CoreWebView2Environment.CreateAsync(null, info.profileDir);
                if (IsDisposed) return;
                await view.EnsureCoreWebView2Async(environment);
                if (IsDisposed) return;
                CoreWebView2 core = view.CoreWebView2;
                core.Settings.AreDevToolsEnabled = false;
                core.Settings.AreDefaultContextMenusEnabled = false;
                core.Settings.IsStatusBarEnabled = false;
                core.Settings.AreHostObjectsAllowed = false;
                core.Settings.IsWebMessageEnabled = true;
                core.Settings.IsBuiltInErrorPageEnabled = false;
                core.NavigationStarting += (s, e) => {
                    if (parked ? e.Uri != "about:blank" : !IsLocal(e.Uri)) e.Cancel = true;
                };
                core.FrameNavigationStarting += (s, e) => {
                    if (e.Uri != "about:blank" && !IsLocal(e.Uri)) e.Cancel = true;
                };
                core.NewWindowRequested += (s, e) => { e.Handled = true; };
                core.LaunchingExternalUriScheme += (s, e) => { e.Cancel = true; };
                core.PermissionRequested += (s, e) => { e.State = CoreWebView2PermissionState.Deny; };
                core.WindowCloseRequested += (s, e) => QueueExit();
                core.WebMessageReceived += (s, e) => {
                    if (!IsLocal(e.Source)) return;
                    string value;
                    try { value = e.TryGetWebMessageAsString(); } catch { return; }
                    if (value == "vtsuite:close-cancelled") timeout.Stop();
                    if (value == "vtsuite:close-approved") QueueExit();
                };
                core.DocumentTitleChanged += (s, e) => {
                    string title = core.DocumentTitle;
                    if (!String.IsNullOrWhiteSpace(title) && !title.Contains("://")
                        && !title.Contains("vtsuite-window") && title.Length <= 200) Text = title;
                };
                core.NavigationCompleted += (s, e) => {
                    if (parked) {
                        if (!e.IsSuccess || core.Source != "about:blank") { ExitPanel(); return; }
                        Console.WriteLine("PARKED");
                        Console.Out.Flush();
                        return;
                    }
                    if (!loading) return;
                    if (!e.IsSuccess) { Program.Fail(); QueueExit(); return; }
                    loading = false;
                    Program.Ready();
                };
                core.ProcessFailed += (s, e) => {
                    if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited ||
                        e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited) QueueExit();
                };
                core.Navigate(info.url);
            } catch { Program.Fail(); ExitPanel(); }
        }

        private void ReadCommands() {
            try {
                string command;
                while ((command = Console.ReadLine()) != null) {
                    if (command == "CLOSE") break;
                    if (command == "PARK") BeginInvoke((Action)Park);
                    if (command.StartsWith("{", StringComparison.Ordinal)) {
                        var next = Launch.Read(command);
                        BeginInvoke((Action)(() => Reopen(next)));
                    }
                    if (command == "FOCUS" && !hidden) BeginInvoke((Action)(() => {
                        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
                        Activate();
                        SetForegroundWindow(Handle);
                    }));
                }
            } catch { }
            QueueExit();
        }

        private void QueueExit() {
            try { BeginInvoke((Action)ExitPanel); } catch (InvalidOperationException) { }
        }
        private void ExitPanel() {
            if (IsDisposed || allowClose) return;
            allowClose = true;
            Close();
        }
        protected override void OnFormClosing(FormClosingEventArgs e) {
            if (!allowClose && !loading && e.CloseReason == CloseReason.UserClosing) {
                e.Cancel = true;
                if (!timeout.Enabled) {
                    timeout.Start();
                    try { view.CoreWebView2.PostWebMessageAsString("vtsuite:request-close"); } catch { }
                }
            }
            base.OnFormClosing(e);
        }
    }

    internal static class Program {
        private static bool reported;
        internal static void Ready() {
            Console.WriteLine("READY");
            Console.Out.Flush();
            reported = true;
        }
        internal static void Fail() {
            Environment.ExitCode = 1;
            if (reported) return;
            reported = true;
            try { Console.WriteLine("ERROR"); Console.Out.Flush(); } catch { }
        }

        [STAThread]
        private static void Main() {
            try {
                Console.SetIn(new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false)));
                Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)));
                var info = Launch.Read(Console.ReadLine());
                Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                using (var form = new PluginWindow(info)) Application.Run(form);
            } catch { Fail(); }
        }
    }
}
