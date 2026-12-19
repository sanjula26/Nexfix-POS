using System;
using System.Collections.Generic;
using System.Data;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace Nexfix.CrystalBridge
{
    internal static class Program
    {
        private const int MaxInputBytes = 12 * 1024 * 1024;
        private const int MaxTables = 8;
        private const int MaxColumns = 48;
        private const int MaxRows = 25000;
        private const int MaxCellChars = 12000;
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = MaxInputBytes, RecursionLimit = 32 };

        [STAThread]
        private static int Main()
        {
            try
            {
                string requestText = ReadRequest();
                var request = Json.Deserialize<Dictionary<string, object>>(requestText);
                if (request == null) return WriteError("INVALID_REQUEST", "Request must be a JSON object.");
                string action = GetString(request, "action", 20);
                Dictionary<string, object> response;
                if (action == "health") response = Health(GetString(request, "templatesDirectory", 2048));
                else if (action == "render") response = Render(request);
                else if (action == "preview") response = Preview(request);
                else return WriteError("UNSUPPORTED_ACTION", "Only health, render and preview actions are supported.");
                Console.Out.Write(Json.Serialize(response));
                return 0;
            }
            catch (BridgeException ex) { return WriteError(ex.Code, ex.Message); }
            catch (Exception ex)
            {
                return WriteError("CRYSTAL_BRIDGE_ERROR", SafeMessage(ex));
            }
        }

        private static string ReadRequest()
        {
            using (var input = new MemoryStream())
            {
                var buffer = new byte[8192];
                int read;
                while ((read = Console.OpenStandardInput().Read(buffer, 0, buffer.Length)) > 0)
                {
                    input.Write(buffer, 0, read);
                    if (input.Length > MaxInputBytes) throw new BridgeException("REQUEST_TOO_LARGE", "Crystal request exceeds the 12 MB limit.");
                }
                return new UTF8Encoding(false, true).GetString(input.ToArray());
            }
        }

        private static Dictionary<string, object> Health(string templatesDirectory)
        {
            string version = null;
            string fileVersion = null;
            bool runtimeAvailable = false;
            try
            {
                var engine = Assembly.Load(new AssemblyName("CrystalDecisions.CrystalReports.Engine"));
                version = engine.GetName().Version == null ? null : engine.GetName().Version.ToString();
                fileVersion = FileVersionInfo.GetVersionInfo(engine.Location).FileVersion;
                runtimeAvailable = engine.GetType("CrystalDecisions.CrystalReports.Engine.ReportDocument", false) != null;
            }
            catch { runtimeAvailable = false; }

            var available = GetAvailableTemplates(templatesDirectory, fileVersion);
            return new Dictionary<string, object>
            {
                { "ok", true }, { "protocolVersion", 1 }, { "runtimeAvailable", runtimeAvailable },
                { "engineAssemblyVersion", version }, { "engineFileVersion", fileVersion }, { "architecture", "x64" },
                { "targetFramework", ".NET Framework 4.8" }, { "availableReportIds", available }
            };
        }

        private static Dictionary<string, object> Render(Dictionary<string, object> request)
        {
            string reportId = GetString(request, "reportId", 80);
            if (!IsSafeId(reportId)) throw new BridgeException("INVALID_REPORT_ID", "Report ID is not valid.");
            string templatesDirectory = GetString(request, "templatesDirectory", 2048);
            string outputPath = GetString(request, "outputPath", 2048);
            string format = GetString(request, "format", 12);
            string exportEnum;
            string extension = GetExportExtension(format, out exportEnum);
            if (String.IsNullOrWhiteSpace(outputPath) || !Path.IsPathRooted(outputPath) || !outputPath.EndsWith(extension, StringComparison.OrdinalIgnoreCase))
                throw new BridgeException("INVALID_OUTPUT_PATH", "Output path extension does not match the selected Crystal format.");

            string templatePath = ResolveTemplate(templatesDirectory, reportId);
            if (!File.Exists(templatePath)) throw new BridgeException("REPORT_TEMPLATE_NOT_FOUND", "The selected Crystal report template is not installed.");
            if (!Directory.Exists(Path.GetDirectoryName(outputPath))) throw new BridgeException("OUTPUT_DIRECTORY_MISSING", "The selected output folder does not exist.");

            var tables = BuildDataSet(request);
            ExportReport(templatePath, outputPath, tables, exportEnum);
            var info = new FileInfo(outputPath);
            if (!info.Exists || info.Length <= 0) throw new BridgeException("EMPTY_EXPORT", "Crystal Reports did not create an output file.");
            return new Dictionary<string, object> { { "ok", true }, { "reportId", reportId }, { "outputBytes", info.Length }, { "format", format } };
        }

        private static Dictionary<string, object> Preview(Dictionary<string, object> request)
        {
            string reportId = GetString(request, "reportId", 80);
            if (!IsSafeId(reportId)) throw new BridgeException("INVALID_REPORT_ID", "Report ID is not valid.");
            string templatesDirectory = GetString(request, "templatesDirectory", 2048);
            string templatePath = ResolveTemplate(templatesDirectory, reportId);
            if (!File.Exists(templatePath)) throw new BridgeException("REPORT_TEMPLATE_NOT_FOUND", "The selected Crystal report template is not installed.");

            var tables = BuildDataSet(request);
            Type reportType;
            object report = CreateReportDocument(templatePath, tables, out reportType);
            try
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Assembly viewerAssembly = Assembly.Load(new AssemblyName("CrystalDecisions.Windows.Forms"));
                Type viewerType = viewerAssembly.GetType("CrystalDecisions.Windows.Forms.CrystalReportViewer", true);
                var viewer = Activator.CreateInstance(viewerType) as Control;
                if (viewer == null) throw new BridgeException("CRYSTAL_VIEWER_UNAVAILABLE", "Installed Crystal runtime does not expose the Windows Forms viewer.");
                PropertyInfo reportSource = viewerType.GetProperty("ReportSource");
                if (reportSource == null) throw new BridgeException("CRYSTAL_VIEWER_UNAVAILABLE", "Crystal viewer ReportSource property is unavailable.");
                reportSource.SetValue(viewer, report, null);
                using (var form = new Form())
                {
                    string title = GetString(request, "title", 180);
                    form.Text = String.IsNullOrWhiteSpace(title) ? "NexFix Crystal Reports" : title;
                    form.Width = 1280;
                    form.Height = 850;
                    form.MinimumSize = new System.Drawing.Size(800, 600);
                    form.StartPosition = FormStartPosition.CenterScreen;
                    viewer.Dock = DockStyle.Fill;
                    form.Controls.Add(viewer);
                    Application.Run(form);
                }
                return new Dictionary<string, object> { { "ok", true }, { "reportId", reportId }, { "closed", true } };
            }
            finally
            {
                CloseReportDocument(report, reportType);
            }
        }

        private static string GetExportExtension(string format, out string exportEnum)
        {
            switch (format)
            {
                case "pdf": exportEnum = "PortableDocFormat"; return ".pdf";
                case "xls": exportEnum = "Excel"; return ".xls";
                case "rtf": exportEnum = "RichText"; return ".rtf";
                case "doc": exportEnum = "WordForWindows"; return ".doc";
                default: throw new BridgeException("UNSUPPORTED_EXPORT_FORMAT", "Supported Crystal formats are PDF, Excel 97-2003, RTF and Word 97-2003.");
            }
        }

        private static List<string> GetAvailableTemplates(string templatesDirectory, string runtimeFileVersion)
        {
            var ids = new List<string>();
            if (String.IsNullOrWhiteSpace(runtimeFileVersion) || String.IsNullOrWhiteSpace(templatesDirectory) || !Directory.Exists(templatesDirectory)) return ids;
            string manifestPath = Path.Combine(Path.GetFullPath(templatesDirectory), "manifest.json");
            if (!File.Exists(manifestPath)) return ids;
            try
            {
                var manifest = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(manifestPath, Encoding.UTF8));
                string defaultTemplate = GetString(manifest, "defaultTemplate", 120);
                string defaultMinimumVersion = GetString(manifest, "minimumRuntimeVersion", 32);
                if (IsEnabled(manifest, "defaultTemplateEnabled") && IsSafeTemplateFileName(defaultTemplate) && MeetsMinimumRuntimeVersion(runtimeFileVersion, defaultMinimumVersion) && File.Exists(Path.Combine(templatesDirectory, defaultTemplate))) ids.Add("*");
                var reports = manifest != null && manifest.ContainsKey("reports") ? manifest["reports"] as object[] : null;
                if (reports == null) return ids;
                foreach (var entry in reports)
                {
                    var item = entry as Dictionary<string, object>;
                    if (item == null || !IsEnabled(item, "enabled")) continue;
                    string id = GetString(item, "id", 80);
                    string fileName = GetString(item, "fileName", 120);
                    string minimumRuntimeVersion = GetString(item, "minimumRuntimeVersion", 32);
                    if (IsSafeId(id) && IsSafeTemplateFileName(fileName) && MeetsTemplateRuntimeVersion(runtimeFileVersion, defaultMinimumVersion, minimumRuntimeVersion) && File.Exists(Path.Combine(templatesDirectory, fileName))) ids.Add(id);
                }
            }
            catch { return new List<string>(); }
            return ids.Distinct(StringComparer.Ordinal).ToList();
        }

        private static string GetRuntimeFileVersion()
        {
            try
            {
                var engine = Assembly.Load(new AssemblyName("CrystalDecisions.CrystalReports.Engine"));
                return FileVersionInfo.GetVersionInfo(engine.Location).FileVersion;
            }
            catch { return null; }
        }

        private static bool MeetsTemplateRuntimeVersion(string runtimeFileVersion, string manifestMinimumVersion, string reportMinimumVersion)
        {
            // The manifest baseline always applies; an individual report may require an even newer runtime.
            return MeetsMinimumRuntimeVersion(runtimeFileVersion, manifestMinimumVersion)
                && MeetsMinimumRuntimeVersion(runtimeFileVersion, reportMinimumVersion);
        }

        private static bool MeetsMinimumRuntimeVersion(string runtimeFileVersion, string minimumRuntimeVersion)
        {
            if (String.IsNullOrWhiteSpace(minimumRuntimeVersion)) return true;
            Version current;
            Version minimum;
            return Version.TryParse(runtimeFileVersion, out current)
                && Version.TryParse(minimumRuntimeVersion, out minimum)
                && current.CompareTo(minimum) >= 0;
        }

        private static string ResolveTemplate(string templatesDirectory, string reportId)
        {
            if (String.IsNullOrWhiteSpace(templatesDirectory)) throw new BridgeException("TEMPLATE_DIRECTORY_MISSING", "Crystal template directory is not configured.");
            string root = Path.GetFullPath(templatesDirectory);
            string manifestPath = Path.Combine(root, "manifest.json");
            if (!File.Exists(manifestPath)) throw new BridgeException("REPORT_TEMPLATE_NOT_FOUND", "No Crystal report templates are installed.");
            var manifest = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(manifestPath, Encoding.UTF8));
            var reports = manifest != null && manifest.ContainsKey("reports") ? manifest["reports"] as object[] : null;
            if (reports == null) throw new BridgeException("INVALID_TEMPLATE_MANIFEST", "Crystal template manifest is invalid.");
            foreach (var entry in reports)
            {
                var item = entry as Dictionary<string, object>;
                if (item == null || !IsEnabled(item, "enabled") || !String.Equals(GetString(item, "id", 80), reportId, StringComparison.Ordinal)) continue;
                string fileName = GetString(item, "fileName", 120);
                string minimumRuntimeVersion = GetString(item, "minimumRuntimeVersion", 32);
                if (!IsSafeTemplateFileName(fileName)) throw new BridgeException("INVALID_TEMPLATE_MANIFEST", "Crystal template filename is invalid.");
                if (!MeetsTemplateRuntimeVersion(GetRuntimeFileVersion(), GetString(manifest, "minimumRuntimeVersion", 32), minimumRuntimeVersion))
                    throw new BridgeException("CRYSTAL_RUNTIME_TOO_OLD", "The installed SAP Crystal runtime is older than the minimum version required by this report template.");
                string fullPath = Path.GetFullPath(Path.Combine(root, fileName));
                if (!fullPath.StartsWith(root.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                    throw new BridgeException("INVALID_TEMPLATE_MANIFEST", "Crystal template path is outside the template directory.");
                return fullPath;
            }
            string defaultTemplate = GetString(manifest, "defaultTemplate", 120);
            string defaultMinimumVersion = GetString(manifest, "minimumRuntimeVersion", 32);
            if (IsEnabled(manifest, "defaultTemplateEnabled") && IsSafeTemplateFileName(defaultTemplate) && MeetsMinimumRuntimeVersion(runtimeFileVersion: GetRuntimeFileVersion(), minimumRuntimeVersion: defaultMinimumVersion))
            {
                string defaultPath = Path.GetFullPath(Path.Combine(root, defaultTemplate));
                if (defaultPath.StartsWith(root.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) && File.Exists(defaultPath))
                    return defaultPath;
            }
            throw new BridgeException("REPORT_NOT_ALLOWLISTED", "This report is not enabled for Crystal Reports.");
        }

        private static DataSet BuildDataSet(Dictionary<string, object> request)
        {
            var rawTables = request.ContainsKey("tables") ? request["tables"] as object[] : null;
            if (rawTables == null || rawTables.Length == 0 || rawTables.Length > MaxTables)
                throw new BridgeException("INVALID_DATASET", "A dataset with 1 to 8 tables is required.");
            var dataSet = new DataSet("NexfixCrystalData") { Locale = CultureInfo.InvariantCulture, EnforceConstraints = false };
            int totalRows = 0;
            foreach (var rawTable in rawTables)
            {
                var tableSpec = rawTable as Dictionary<string, object>;
                if (tableSpec == null) throw new BridgeException("INVALID_DATASET", "Dataset table definition is invalid.");
                string tableName = GetString(tableSpec, "name", 64);
                if (!IsSafeFieldName(tableName)) throw new BridgeException("INVALID_DATASET", "Dataset table name is invalid.");
                if (dataSet.Tables.Contains(tableName)) throw new BridgeException("INVALID_DATASET", "Dataset table names must be unique.");
                var rawColumns = tableSpec.ContainsKey("columns") ? tableSpec["columns"] as object[] : null;
                var rawRows = tableSpec.ContainsKey("rows") ? tableSpec["rows"] as object[] : null;
                if (rawColumns == null || rawColumns.Length == 0 || rawColumns.Length > MaxColumns || rawRows == null)
                    throw new BridgeException("INVALID_DATASET", "Dataset columns or rows are invalid.");
                totalRows += rawRows.Length;
                if (totalRows > MaxRows) throw new BridgeException("DATASET_TOO_LARGE", "Crystal reports are limited to 25,000 rows per export.");
                var table = new DataTable(tableName) { Locale = CultureInfo.InvariantCulture };
                foreach (var rawColumn in rawColumns)
                {
                    var columnSpec = rawColumn as Dictionary<string, object>;
                    if (columnSpec == null) throw new BridgeException("INVALID_DATASET", "Dataset column definition is invalid.");
                    string columnName = GetString(columnSpec, "name", 64);
                    string typeName = GetString(columnSpec, "type", 20);
                    if (!IsSafeFieldName(columnName) || table.Columns.Contains(columnName)) throw new BridgeException("INVALID_DATASET", "Dataset column name is invalid or duplicated.");
                    table.Columns.Add(columnName, ResolveDataType(typeName));
                }
                foreach (var rawRow in rawRows)
                {
                    var values = rawRow as object[];
                    if (values == null || values.Length != table.Columns.Count) throw new BridgeException("INVALID_DATASET", "Dataset row does not match the declared schema.");
                    var row = table.NewRow();
                    for (int i = 0; i < values.Length; i++) row[i] = ConvertValue(values[i], table.Columns[i].DataType);
                    table.Rows.Add(row);
                }
                dataSet.Tables.Add(table);
            }
            return dataSet;
        }

        private static Type ResolveDataType(string typeName)
        {
            switch (typeName)
            {
                case "string": return typeof(string);
                case "decimal": return typeof(decimal);
                case "int": return typeof(int);
                case "long": return typeof(long);
                case "double": return typeof(double);
                case "bool": return typeof(bool);
                case "datetime": return typeof(DateTime);
                default: throw new BridgeException("INVALID_DATASET", "Dataset column type is not supported.");
            }
        }

        private static object ConvertValue(object value, Type targetType)
        {
            if (value == null) return DBNull.Value;
            try
            {
                if (targetType == typeof(string))
                {
                    string text = Convert.ToString(value, CultureInfo.InvariantCulture) ?? String.Empty;
                    if (text.Length > MaxCellChars) throw new BridgeException("CELL_TOO_LARGE", "A report cell exceeds the 12,000 character limit.");
                    return text;
                }
                if (targetType == typeof(DateTime))
                {
                    DateTime date;
                    if (!DateTime.TryParse(Convert.ToString(value, CultureInfo.InvariantCulture), CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out date))
                        throw new BridgeException("INVALID_DATASET", "A report date value is invalid.");
                    return date;
                }
                if (targetType == typeof(bool)) return Convert.ToBoolean(value, CultureInfo.InvariantCulture);
                return Convert.ChangeType(value, targetType, CultureInfo.InvariantCulture);
            }
            catch (BridgeException) { throw; }
            catch { throw new BridgeException("INVALID_DATASET", "A report value does not match its declared data type."); }
        }

        private static object CreateReportDocument(string templatePath, DataSet dataSet, out Type reportType)
        {
            Assembly engine = Assembly.Load(new AssemblyName("CrystalDecisions.CrystalReports.Engine"));
            reportType = engine.GetType("CrystalDecisions.CrystalReports.Engine.ReportDocument", true);
            object report = Activator.CreateInstance(reportType);
            try
            {
                MethodInfo load = reportType.GetMethods().FirstOrDefault(m => m.Name == "Load" && m.GetParameters().Length == 1 && m.GetParameters()[0].ParameterType == typeof(string));
                if (load == null) throw new BridgeException("CRYSTAL_API_UNAVAILABLE", "Installed Crystal runtime does not expose the expected report load API.");
                load.Invoke(report, new object[] { templatePath });
                MethodInfo setData = reportType.GetMethod("SetDataSource", new[] { typeof(DataSet) });
                if (setData == null) throw new BridgeException("CRYSTAL_API_UNAVAILABLE", "Installed Crystal runtime does not expose the expected dataset API.");
                setData.Invoke(report, new object[] { dataSet });
                return report;
            }
            catch (TargetInvocationException ex)
            {
                CloseReportDocument(report, reportType);
                throw new BridgeException("CRYSTAL_RENDER_FAILED", SafeMessage(ex.InnerException ?? ex));
            }
            catch
            {
                CloseReportDocument(report, reportType);
                throw;
            }
        }

        private static void ExportReport(string templatePath, string outputPath, DataSet dataSet, string exportEnum)
        {
            Assembly shared = Assembly.Load(new AssemblyName("CrystalDecisions.Shared"));
            Type exportType = shared.GetType("CrystalDecisions.Shared.ExportFormatType", true);
            Type reportType;
            object report = CreateReportDocument(templatePath, dataSet, out reportType);
            try
            {
                object exportFormat = Enum.Parse(exportType, exportEnum, true);
                MethodInfo export = reportType.GetMethods().FirstOrDefault(m => m.Name == "ExportToDisk" && m.GetParameters().Length == 2 && m.GetParameters()[0].ParameterType == exportType && m.GetParameters()[1].ParameterType == typeof(string));
                if (export == null) throw new BridgeException("CRYSTAL_API_UNAVAILABLE", "Installed Crystal runtime does not expose the expected export API.");
                export.Invoke(report, new[] { exportFormat, (object)outputPath });
            }
            catch (TargetInvocationException ex)
            {
                throw new BridgeException("CRYSTAL_RENDER_FAILED", SafeMessage(ex.InnerException ?? ex));
            }
            finally
            {
                CloseReportDocument(report, reportType);
            }
        }

        private static void CloseReportDocument(object report, Type reportType)
        {
            if (report == null || reportType == null) return;
            try { reportType.GetMethod("Close", Type.EmptyTypes)?.Invoke(report, null); } catch { }
            try { (report as IDisposable)?.Dispose(); } catch { }
        }

        private static string GetString(Dictionary<string, object> value, string key, int maxLength)
        {
            object raw;
            if (value == null || !value.TryGetValue(key, out raw) || !(raw is string)) return String.Empty;
            string text = ((string)raw).Trim();
            if (text.Length > maxLength) throw new BridgeException("INVALID_REQUEST", key + " exceeds its allowed length.");
            return text;
        }

        private static bool IsEnabled(Dictionary<string, object> value, string key)
        {
            object raw;
            return value != null && value.TryGetValue(key, out raw) && raw is bool && (bool)raw;
        }

        private static bool IsSafeId(string value) { return !String.IsNullOrWhiteSpace(value) && value.Length <= 80 && value.All(c => Char.IsLetterOrDigit(c) || c == '-' || c == '_'); }
        private static bool IsSafeFieldName(string value) { return !String.IsNullOrWhiteSpace(value) && value.Length <= 64 && (Char.IsLetter(value[0]) || value[0] == '_') && value.All(c => Char.IsLetterOrDigit(c) || c == '_'); }
        private static bool IsSafeTemplateFileName(string value) { return !String.IsNullOrWhiteSpace(value) && value.Length <= 120 && String.Equals(Path.GetFileName(value), value, StringComparison.Ordinal) && value.EndsWith(".rpt", StringComparison.OrdinalIgnoreCase); }
        private static string SafeMessage(Exception ex)
        {
            string message = ex == null ? "Unexpected Crystal Reports error." : (ex.Message ?? "Unexpected Crystal Reports error.");
            message = message.Replace("\r", " ").Replace("\n", " ").Trim();
            return message.Length > 500 ? message.Substring(0, 500) : message;
        }
        private static int WriteError(string code, string message)
        {
            Console.Out.Write(Json.Serialize(new Dictionary<string, object> { { "ok", false }, { "code", code }, { "error", message } }));
            return 1;
        }
    }

    internal sealed class BridgeException : Exception
    {
        public string Code { get; private set; }
        public BridgeException(string code, string message) : base(message) { Code = code; }
    }
}
